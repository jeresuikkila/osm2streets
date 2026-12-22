use geojson::{Feature, Geometry, Value as GeoValue};
use geom::{PolyLine, Pt2D};

use super::railways::{
    maybe_simplify, offset_ribbon_ring, oriented_rect_ring, polyline_ribbon_ring, push_polygons,
    GpsProjector, RailArm, RailwayLod, RailwayRenderOptions, RailwayStyle,
};
use crate::railway::{
    RailwayElectrification, RailwayInfo, RailwayKind, RailwayPlatformInfo, RailwayStop,
};
use crate::Road;

/// Returns true if a track should display overhead catenary contact wire / support structures.
pub(super) fn has_overhead_catenary(info: &RailwayInfo) -> bool {
    if info.is_tunnel || info.kind == RailwayKind::Monorail {
        return false;
    }
    match info.electrification {
        Some(RailwayElectrification::ContactLine) => true,
        Some(_) => false,
        None => matches!(info.kind, RailwayKind::Tram | RailwayKind::LightRail),
    }
}

/// Generates oriented sleeper rings AND optional rail tie-plate / Pandrol fastener clip rings
/// in a single O(V + S) linear pass over polyline segments — zero trigonometry, zero earcut.
#[allow(clippy::too_many_arguments)]
pub(super) fn append_sleeper_and_fastener_rings(
    track: &PolyLine,
    spacing: f64,
    sleeper_length: f64,
    sleeper_width: f64,
    half_gauge: f64,
    proj: &GpsProjector,
    out_sleepers: &mut Vec<Vec<Vec<Vec<f64>>>>,
    mut out_fasteners: Option<&mut Vec<Vec<Vec<Vec<f64>>>>>,
) {
    let total_len = track.length().inner_meters();
    if total_len < sleeper_width * 1.5 || spacing <= 0.0 {
        return;
    }
    let end_margin = (spacing * 0.5).min(total_len * 0.25);
    let max_dist = total_len - end_margin;
    if end_margin >= max_dist {
        return;
    }

    let est_count = ((max_dist - end_margin) / spacing).ceil().max(0.0) as usize + 1;
    out_sleepers.reserve(est_count);
    if let Some(ref mut fast) = out_fasteners {
        fast.reserve(est_count * 2);
    }

    let hl = sleeper_length / 2.0;
    let hw = sleeper_width / 2.0;
    // Fastener tie-plate half-dimensions: slightly wider than the rail base so clips read clearly
    // on both sides of the rail foot in 3rd-person close-up views.
    let f_along = (sleeper_width * 0.56).clamp(0.09, 0.14);
    let f_across = 0.16;

    let mut dist_so_far = 0.0;
    let mut next_sleeper = end_margin;

    for pair in track.points().windows(2) {
        let (p0, p1) = (pair[0], pair[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let seg_len = dx.hypot(dy);
        if seg_len < 1e-6 {
            continue;
        }
        let seg_end = dist_so_far + seg_len;
        if next_sleeper <= seg_end {
            let inv_len = 1.0 / seg_len;
            let ux = dx * inv_len;
            let uy = dy * inv_len;
            // Unit cross-track normal (-uy, ux)
            let nx_u = -uy;
            let ny_u = ux;

            let tx = ux * hw;
            let ty = uy * hw;
            let nx = nx_u * hl;
            let ny = ny_u * hl;

            let ftx = ux * f_along;
            let fty = uy * f_along;
            let fnx = nx_u * f_across;
            let fny = ny_u * f_across;

            while next_sleeper <= seg_end && next_sleeper < max_dist {
                let along = next_sleeper - dist_so_far;
                let cx = p0.x() + ux * along;
                let cy = p0.y() + uy * along;

                let c0 = proj.project_xy(cx - tx - nx, cy - ty - ny);
                let c1 = proj.project_xy(cx + tx - nx, cy + ty - ny);
                let c2 = proj.project_xy(cx + tx + nx, cy + ty + ny);
                let c3 = proj.project_xy(cx - tx + nx, cy - ty + ny);

                out_sleepers.push(vec![vec![
                    vec![c0[0], c0[1]],
                    vec![c1[0], c1[1]],
                    vec![c2[0], c2[1]],
                    vec![c3[0], c3[1]],
                    vec![c0[0], c0[1]],
                ]]);

                if let Some(ref mut fast) = out_fasteners {
                    for side in [-1.0, 1.0] {
                        let fx = cx + nx_u * (side * half_gauge);
                        let fy = cy + ny_u * (side * half_gauge);

                        let p_0 = proj.project_xy(fx - ftx - fnx, fy - fty - fny);
                        let p_1 = proj.project_xy(fx + ftx - fnx, fy + fty - fny);
                        let p_2 = proj.project_xy(fx + ftx + fnx, fy + fty + fny);
                        let p_3 = proj.project_xy(fx - ftx + fnx, fy - fty + fny);

                        fast.push(vec![vec![
                            vec![p_0[0], p_0[1]],
                            vec![p_1[0], p_1[1]],
                            vec![p_2[0], p_2[1]],
                            vec![p_3[0], p_3[1]],
                            vec![p_0[0], p_0[1]],
                        ]]);
                    }
                }

                next_sleeper += spacing;
            }
        }
        dist_so_far = seg_end;
        if next_sleeper >= max_dist {
            break;
        }
    }
}

/// Appends flush granite/concrete header stone aprons flanking embedded streetcar rails.
pub(super) fn append_tram_aprons(
    tracks: &[PolyLine],
    half_gauge: f64,
    rail_w: f64,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<Feature>,
) {
    let apron_w = 0.24;
    let apron_off = half_gauge + rail_w * 0.5 + apron_w * 0.5 + 0.04;
    let mut apron_polys = Vec::new();
    for track in tracks {
        for side in [-1.0, 1.0] {
            if let Some(ring) = offset_ribbon_ring(track, side * apron_off, apron_w, proj) {
                apron_polys.push(vec![ring]);
            }
        }
    }
    push_polygons(out, apron_polys, "tram apron", opts.batch_multi_polygons);
}

/// Appends concrete edging curbs flanking grassy tram / light-rail track beds (`surface=grass`).
pub(super) fn append_grass_borders(
    center: &PolyLine,
    bed_width: f64,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<Feature>,
) {
    let border_w = 0.16;
    let border_off = bed_width / 2.0 + border_w * 0.5;
    let mut border_polys = Vec::new();
    for side in [-1.0, 1.0] {
        if let Some(ring) = offset_ribbon_ring(center, side * border_off, border_w, proj) {
            border_polys.push(vec![ring]);
        }
    }
    push_polygons(
        out,
        border_polys,
        "rail grass border",
        opts.batch_multi_polygons,
    );
}

/// Appends raised concrete safety parapets along both outer edges of elevated railway bridges/viaducts.
pub(super) fn append_bridge_parapets(
    center: &PolyLine,
    bed_width: f64,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<Feature>,
) {
    let parapet_w = 0.30;
    let parapet_off = bed_width / 2.0 + parapet_w * 0.45;
    let mut parapet_polys = Vec::new();
    for side in [-1.0, 1.0] {
        if let Some(ring) = offset_ribbon_ring(center, side * parapet_off, parapet_w, proj) {
            parapet_polys.push(vec![ring]);
        }
    }
    push_polygons(
        out,
        parapet_polys,
        "rail bridge parapet",
        opts.batch_multi_polygons,
    );
}

/// Appends overhead catenary contact wires (5.45 m elevation) and, on non-embedded corridors,
/// trackside steel H-beam masts (6.4 m) with cantilevered support arms (5.55 m).
pub(super) fn append_catenary_features(
    center: &PolyLine,
    track_centers: &[PolyLine],
    bed_width: f64,
    info: &RailwayInfo,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<Feature>,
) {
    // 1. Overhead contact wire centered above each track (drawn for both streetcars and open rail).
    let mut wire_polys = Vec::new();
    for track in track_centers {
        if let Some(ring) = polyline_ribbon_ring(track, 0.055, proj) {
            wire_polys.push(vec![ring]);
        }
    }
    push_polygons(out, wire_polys, "catenary wire", opts.batch_multi_polygons);

    // 2. Trackside masts + cantilever cross-arms only on dedicated right-of-way (not embedded
    // streetcars where poles would land in adjacent car lanes).
    if info.embedded {
        return;
    }

    let total_len = center.length().inner_meters();
    if total_len < 6.0 {
        return;
    }

    let mast_spacing: f64 = 28.0;
    let first_mast = (mast_spacing * 0.4).min(total_len * 0.5);
    let max_dist = (total_len - 3.0).max(first_mast + 0.1);

    let mast_offset = bed_width / 2.0 + 0.36;
    let far_reach = if track_centers.len() > 1 {
        bed_width / 2.0 - 0.35
    } else {
        0.30
    };
    let arm_len = mast_offset + far_reach + 0.12;
    let arm_center_offset = (mast_offset - far_reach) * 0.5;

    let mut mast_polys = Vec::new();
    let mut arm_polys = Vec::new();

    let mut dist_so_far = 0.0;
    let mut next_mast = first_mast;

    for pair in center.points().windows(2) {
        let (p0, p1) = (pair[0], pair[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let seg_len = dx.hypot(dy);
        if seg_len < 1e-6 {
            continue;
        }
        let seg_end = dist_so_far + seg_len;
        if next_mast <= seg_end {
            let inv_len = 1.0 / seg_len;
            let ux = dx * inv_len;
            let uy = dy * inv_len;
            // Right-hand side normal in screen/map coordinates: (-uy, ux)
            let nx = -uy;
            let ny = ux;

            while next_mast <= seg_end && next_mast <= max_dist {
                let along = next_mast - dist_so_far;
                let cx = p0.x() + ux * along;
                let cy = p0.y() + uy * along;

                let mast_pt = Pt2D::new(cx + nx * mast_offset, cy + ny * mast_offset);
                mast_polys.push(vec![oriented_rect_ring(
                    mast_pt, ux, uy, 0.28, 0.28, proj,
                )]);

                let arm_pt = Pt2D::new(cx + nx * arm_center_offset, cy + ny * arm_center_offset);
                arm_polys.push(vec![oriented_rect_ring(
                    arm_pt, ux, uy, arm_len, 0.14, proj,
                )]);

                next_mast += mast_spacing;
            }
        }
        dist_so_far = seg_end;
        if next_mast > max_dist {
            break;
        }
    }

    push_polygons(out, mast_polys, "catenary mast", opts.batch_multi_polygons);
    push_polygons(out, arm_polys, "catenary arm", opts.batch_multi_polygons);
}

/// Appends check/guard rails along the middle of switch connectors and a manganese-steel frog nose
/// casting where diverging routes split inside a 3+ arm pure-railway turnout.
pub(super) fn append_switch_details(
    curves: &[PolyLine],
    half_gauge: f64,
    rail_w: f64,
    proj: &GpsProjector,
    guard_polys: &mut Vec<Vec<Vec<Vec<f64>>>>,
    frog_polys: &mut Vec<Vec<Vec<Vec<f64>>>>,
) {
    let guard_w = (rail_w * 0.72).clamp(0.06, 0.09);
    let guard_off = (half_gauge - rail_w * 0.5 - 0.085).max(0.15);

    for curve in curves {
        let len = curve.length().inner_meters();
        if len < 3.0 {
            continue;
        }
        // Extract the central 48% sub-polyline where wheel flanges are guided past the frog.
        let d_start = len * 0.26;
        let d_end = len * 0.74;
        if let Some(sub) = extract_sub_polyline(curve, d_start, d_end) {
            for side in [-1.0, 1.0] {
                if let Some(ring) = offset_ribbon_ring(&sub, side * guard_off, guard_w, proj) {
                    guard_polys.push(vec![ring]);
                }
            }
        }
    }

    // Place a bright manganese-steel frog nose casting at the approximate point where two
    // diverging track curves separate by ~0.5 * gauge (the physical crossing nose).
    if curves.len() >= 2 {
        let c0 = &curves[0];
        let c1 = &curves[1];
        if let Some((frog_pt, ux, uy)) = estimate_frog_nose(c0, c1, half_gauge) {
            let ring = oriented_rect_ring(frog_pt, ux, uy, 0.26, 1.15, proj);
            frog_polys.push(vec![ring]);
        }
    }
}

/// Appends signal / gate mast posts at the outer corners of a rail-road grade crossing.
pub(super) fn append_crossing_posts(
    arms: &[RailArm<'_>],
    proj: &GpsProjector,
    post_polys: &mut Vec<Vec<Vec<Vec<f64>>>>,
) {
    for arm in arms {
        if arm.info.embedded || arm.info.kind == RailwayKind::Monorail {
            continue;
        }
        let n = arm.tracks.len();
        if n == 0 {
            continue;
        }
        let (p_left, d_left) = arm.tracks[0];
        let (p_right, d_right) = arm.tracks[n - 1];
        let half_clear = arm.info.gauge_meters * 0.5 + 1.15;

        // Place one post on the right approach side of each entering arm (classic crossbuck layout).
        let (ux, uy) = d_right;
        let nx = -uy;
        let ny = ux;
        let post_pt = Pt2D::new(
            p_right.x() - ux * 0.65 + nx * half_clear,
            p_right.y() - uy * 0.65 + ny * half_clear,
        );
        post_polys.push(vec![oriented_rect_ring(
            post_pt, ux, uy, 0.24, 0.24, proj,
        )]);

        // If multi-track, also guard the far left approach shoulder.
        if n > 1 {
            let (lux, luy) = d_left;
            let lnx = luy;
            let lny = -lux;
            let left_pt = Pt2D::new(
                p_left.x() - lux * 0.65 + lnx * half_clear,
                p_left.y() - luy * 0.65 + lny * half_clear,
            );
            post_polys.push(vec![oriented_rect_ring(
                left_pt, lux, luy, 0.24, 0.24, proj,
            )]);
        }
    }
}

/// Stamps physical 3D extrusion elevations (`base_height_m`, `height_m`) and PBR-friendly
/// `material` tags onto every feature in `features`.
///
/// `is_flush` should be `true` for embedded streetcar tracks (`embedded=yes` or `embedded_rails=*`
/// on highways) so aprons, grooves, and rails sit flush with the street pavement rather than
/// rising above a ballast bed.
pub(super) fn stamp_3d_attributes(features: &mut [Feature], is_flush: bool) {
    for f in features {
        let Some(rtype) = f.property("type").and_then(|v| v.as_str()) else {
            continue;
        };
        let (base_h, height, material) = elevation_and_material(rtype, is_flush);
        f.set_property("base_height_m", base_h);
        f.set_property("height_m", height);
        f.set_property("material", material);
    }
}

fn elevation_and_material(rtype: &str, is_flush: bool) -> (f64, f64, &'static str) {
    match rtype {
        "rail ballast shoulder" => (0.00, 0.08, "ballast_dark"),
        "rail ballast" => (0.00, 0.14, "ballast"),
        "rail bed grass" => (0.00, 0.10, "grass"),
        "rail grass border" => (0.00, 0.12, "concrete_curb"),
        "rail bed concrete" => (0.00, 0.10, "concrete"),
        "rail bed paved" => (0.00, 0.02, "asphalt"),
        "rail bridge deck" => (0.00, 0.18, "bridge_concrete"),
        "rail bridge parapet" => (0.18, 0.68, "concrete_wall"),
        "rail crossing deck" => {
            if is_flush {
                (0.012, 0.016, "crossing_panel")
            } else {
                (0.01, 0.22, "crossing_panel")
            }
        }
        "rail crossing tactile" => {
            if is_flush {
                (0.026, 0.012, "tactile_yellow")
            } else {
                (0.225, 0.016, "tactile_yellow")
            }
        }
        "rail sleeper" => (0.09, 0.10, "wood"),
        "rail sleeper concrete" => (0.09, 0.10, "concrete"),
        "rail fastener" => (0.19, 0.03, "dark_steel"),
        "tram apron" => (0.012, 0.014, "granite_apron"),
        "tram groove" => {
            if is_flush {
                (0.014, 0.018, "dark_groove")
            } else {
                (0.22, 0.025, "dark_groove")
            }
        }
        "rail base" => (0.19, 0.04, "weathered_steel"),
        "rail" => {
            if is_flush {
                (0.018, 0.028, "polished_steel")
            } else {
                (0.23, 0.10, "polished_steel")
            }
        }
        "rail guard" => (0.21, 0.11, "weathered_steel"),
        "rail switch frog" => (0.23, 0.105, "polished_steel"),
        "third rail" => (0.16, 0.16, "conductor_steel"),
        "funicular cable" => (0.19, 0.05, "steel_cable"),
        "monorail beam" => (0.00, 1.25, "concrete"),
        "rail buffer stop" => (0.19, 1.00, "painted_steel_red"),
        "rail crossing post" => (0.00, 3.20, "painted_steel"),
        "catenary mast" => (0.00, 6.40, "galvanized_steel"),
        "catenary arm" => (5.55, 0.14, "galvanized_steel"),
        "catenary wire" => (5.45, 0.05, "copper_wire"),
        "rail low" => (0.02, 0.08, "steel"),
        // Cartographic / TransitMap fallback z-layers if 3D attributes are opted in
        "rail map casing" | "tram map casing" | "transit map halo" => (0.01, 0.01, "map_casing"),
        "rail map line" | "tram map line" | "transit map line" => (0.02, 0.015, "map_line"),
        "rail map dash" | "rail map tick" | "tram map tick" | "transit map highlight" => {
            (0.035, 0.015, "map_accent")
        }
        _ => (0.01, 0.05, "generic"),
    }
}

/// Extracts a clean sub-polyline between distances `d_start` and `d_end` along `pl` in O(V).
fn extract_sub_polyline(pl: &PolyLine, d_start: f64, d_end: f64) -> Option<PolyLine> {
    if d_end - d_start < 0.25 {
        return None;
    }
    let mut pts = Vec::new();
    let mut dist = 0.0;
    for pair in pl.points().windows(2) {
        let (p0, p1) = (pair[0], pair[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let seg = dx.hypot(dy);
        if seg < 1e-6 {
            continue;
        }
        let seg_end = dist + seg;
        if seg_end >= d_start && dist <= d_end {
            let t0 = ((d_start - dist) / seg).clamp(0.0, 1.0);
            let t1 = ((d_end - dist) / seg).clamp(0.0, 1.0);
            let a = Pt2D::new(p0.x() + dx * t0, p0.y() + dy * t0);
            let b = Pt2D::new(p0.x() + dx * t1, p0.y() + dy * t1);
            if pts.is_empty() {
                pts.push(a);
            }
            if b.dist_to(*pts.last().unwrap()).inner_meters() > 0.02 {
                pts.push(b);
            }
        }
        dist = seg_end;
        if dist > d_end {
            break;
        }
    }
    if pts.len() >= 2 {
        PolyLine::new(pts).ok()
    } else {
        None
    }
}

/// Estimates the crossing nose (frog) point & orientation between two diverging switch curves
/// by sampling along both curves (aligning directions if the two connectors run opposite ways)
/// to find where their centerlines separate by roughly `half_gauge`.
fn estimate_frog_nose(c0: &PolyLine, c1: &PolyLine, half_gauge: f64) -> Option<(Pt2D, f64, f64)> {
    let l0 = c0.length().inner_meters();
    let l1 = c1.length().inner_meters();
    if l0 < 1.5 || l1 < 1.5 {
        return None;
    }

    // Align c1's sampling direction with c0 so we compare corresponding stations and never sum
    // opposing tangent vectors (which would rotate the frog 90 degrees across the rails).
    let (s0, e0) = (c0.first_pt(), c0.last_pt());
    let (s1, e1) = (c1.first_pt(), c1.last_pt());
    let same_dir = (e0.x() - s0.x()) * (e1.x() - s1.x()) + (e0.y() - s0.y()) * (e1.y() - s1.y()) >= 0.0;

    let samples = 10;
    let target_sep = half_gauge * 0.95;
    let mut best: Option<(f64, Pt2D, f64, f64)> = None;

    for i in 2..=8 {
        let frac = i as f64 / samples as f64;
        let frac1 = if same_dir { frac } else { 1.0 - frac };
        let (p0, d0) = sample_point_and_dir(c0, l0 * frac)?;
        let (p1, raw_d1) = sample_point_and_dir(c1, l1 * frac1)?;
        let d1 = if same_dir {
            raw_d1
        } else {
            (-raw_d1.0, -raw_d1.1)
        };
        let sep = p0.dist_to(p1).inner_meters();
        let err = (sep - target_sep).abs();
        if err < 0.85 && best.map_or(true, |(b_err, _, _, _)| err < b_err) {
            let mid = Pt2D::new((p0.x() + p1.x()) * 0.5, (p0.y() + p1.y()) * 0.5);
            let bx = d0.0 + d1.0;
            let by = d0.1 + d1.1;
            let blen = bx.hypot(by);
            if blen > 1e-4 {
                best = Some((err, mid, bx / blen, by / blen));
            }
        }
    }

    best.map(|(_, pt, ux, uy)| (pt, ux, uy))
}

fn sample_point_and_dir(pl: &PolyLine, target_d: f64) -> Option<(Pt2D, (f64, f64))> {
    let mut dist = 0.0;
    for pair in pl.points().windows(2) {
        let (p0, p1) = (pair[0], pair[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let seg = dx.hypot(dy);
        if seg < 1e-6 {
            continue;
        }
        if dist + seg >= target_d {
            let t = ((target_d - dist) / seg).clamp(0.0, 1.0);
            return Some((
                Pt2D::new(p0.x() + dx * t, p0.y() + dy * t),
                (dx / seg, dy / seg),
            ));
        }
        dist += seg;
    }
    None
}

/// Renders a railway / streetcar / light-rail boarding platform way across Map, Realistic, and 3D.
pub(super) fn render_railway_platform(
    road: &Road,
    plat: &RailwayPlatformInfo,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<Feature>,
) {
    let center = maybe_simplify(&road.center_line, opts.simplify_tolerance_meters);
    let total_len = center.length().inner_meters();
    if total_len < 1.0 {
        return;
    }

    let first_idx = out.len();
    let plat_w = road.total_width().inner_meters().max(2.8);
    let plat_h = match plat.kind {
        RailwayKind::Rail | RailwayKind::Subway | RailwayKind::Preserved => 0.85,
        _ => 0.36,
    };

    if opts.style != RailwayStyle::Realistic {
        // Map style: crisp understated station platform pill bar along the platform centerline.
        let map_w = plat_w.clamp(2.2, 3.2);
        if let Some(ring) = polyline_ribbon_ring(&center, map_w, proj) {
            let mut f = Feature::from(Geometry::new(GeoValue::Polygon(vec![ring])));
            f.set_property("type", "rail map platform");
            f.set_property("style", opts.style.as_str());
            out.push(f);
        }
    } else {
        // 1. Concrete boarding platform deck.
        if let Some(ring) = polyline_ribbon_ring(&center, plat_w, proj) {
            let mut f = Feature::from(Geometry::new(GeoValue::Polygon(vec![ring])));
            f.set_property("type", "rail platform");
            if opts.emit_3d_attributes {
                f.set_property("base_height_m", 0.0);
                f.set_property("height_m", plat_h);
                f.set_property("material", "platform_concrete");
            }
            out.push(f);
        }

        // 2. Safety-yellow tactile boarding strips along both platform edges (Medium/High/CloseUp3D).
        if opts.lod != RailwayLod::Low {
            let tactile_w = 0.26;
            let tactile_off = (plat_w * 0.5 - tactile_w * 0.5 - 0.06).max(0.3);
            let mut tactile_polys = Vec::new();
            for side in [-1.0, 1.0] {
                if let Some(ring) = offset_ribbon_ring(&center, side * tactile_off, tactile_w, proj)
                {
                    tactile_polys.push(vec![ring]);
                }
            }
            let t_start = out.len();
            push_polygons(
                out,
                tactile_polys,
                "rail platform tactile",
                opts.batch_multi_polygons,
            );
            if opts.emit_3d_attributes {
                for f in &mut out[t_start..] {
                    f.set_property("base_height_m", plat_h);
                    f.set_property("height_m", 0.018);
                    f.set_property("material", "tactile_yellow");
                }
            }
        }

        // 3. At CloseUp3D, add sleek steel shelter pillars + overhead boarding canopy along the
        // central 48% of the platform.
        if opts.lod == RailwayLod::CloseUp3D && total_len >= 8.0 {
            let d_start = total_len * 0.26;
            let d_end = total_len * 0.74;
            if let Some(canopy_pl) = extract_sub_polyline(&center, d_start, d_end) {
                let canopy_len = canopy_pl.length().inner_meters();
                let pillar_h = 2.55;
                let mut pillar_polys = Vec::new();
                let n_pillars = ((canopy_len / 7.5).round() as usize).clamp(2, 6);
                for idx in 0..n_pillars {
                    let frac = if n_pillars == 1 {
                        0.5
                    } else {
                        0.12 + 0.76 * (idx as f64 / (n_pillars - 1) as f64)
                    };
                    if let Some((pt, (ux, uy))) = sample_point_and_dir(&canopy_pl, canopy_len * frac)
                    {
                        pillar_polys.push(vec![oriented_rect_ring(pt, ux, uy, 0.20, 0.20, proj)]);
                    }
                }
                let p_start = out.len();
                push_polygons(
                    out,
                    pillar_polys,
                    "rail platform pillar",
                    opts.batch_multi_polygons,
                );
                if opts.emit_3d_attributes {
                    for f in &mut out[p_start..] {
                        f.set_property("base_height_m", plat_h);
                        f.set_property("height_m", pillar_h);
                        f.set_property("material", "galvanized_steel");
                    }
                }

                let canopy_w = (plat_w - 0.35).max(1.8);
                if let Some(ring) = polyline_ribbon_ring(&canopy_pl, canopy_w, proj) {
                    let mut f = Feature::from(Geometry::new(GeoValue::Polygon(vec![ring])));
                    f.set_property("type", "rail platform canopy");
                    if opts.emit_3d_attributes {
                        f.set_property("base_height_m", plat_h + pillar_h);
                        f.set_property("height_m", 0.14);
                        f.set_property("material", "shelter_canopy");
                    }
                    out.push(f);
                }
            }
        }
    }

    let lod_str = opts.lod.as_str();
    let kind_str = plat.kind.as_str();
    for f in &mut out[first_idx..] {
        f.set_property("railway_kind", kind_str);
        f.set_property("road", road.id.0);
        f.set_property("layer", road.layer);
        f.set_property("lod", lod_str);
        if plat.tactile_paving {
            f.set_property("tactile_paving", true);
        }
    }
}

/// Precomputed 16-vertex unit circle (cos, sin) for zero-trig station/stop marker rings.
const UNIT_CIRCLE_16: [(f64, f64); 16] = [
    (1.0, 0.0),
    (0.9238795325, 0.3826834324),
    (0.7071067812, 0.7071067812),
    (0.3826834324, 0.9238795325),
    (0.0, 1.0),
    (-0.3826834324, 0.9238795325),
    (-0.7071067812, 0.7071067812),
    (-0.9238795325, 0.3826834324),
    (-1.0, 0.0),
    (-0.9238795325, -0.3826834324),
    (-0.7071067812, -0.7071067812),
    (-0.3826834324, -0.9238795325),
    (0.0, -1.0),
    (0.3826834324, -0.9238795325),
    (0.7071067812, -0.7071067812),
    (0.9238795325, -0.3826834324),
];

fn circle_ring(pt: Pt2D, radius: f64, proj: &GpsProjector) -> Vec<Vec<f64>> {
    let mut ring = Vec::with_capacity(17);
    for &(cx, cy) in &UNIT_CIRCLE_16 {
        ring.push(proj.project_vec(pt.x() + cx * radius, pt.y() + cy * radius));
    }
    if let Some(first) = ring.first().cloned() {
        ring.push(first);
    }
    ring
}

/// Renders OSM streetcar stops, light-rail stations, and railway halts across Map & Realistic styles.
pub(super) fn render_railway_stops(
    stops: &[RailwayStop],
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<Feature>,
) {
    let is_map_style = opts.style != RailwayStyle::Realistic;
    let lod_str = opts.lod.as_str();
    let style_str = opts.style.as_str();

    for stop in stops {
        if !opts.allows_kind(stop.kind) {
            continue;
        }
        let kind_str = stop.kind.as_str();
        let first_idx = out.len();

        if is_map_style {
            // Iconic circular transit stop / station bullseye marker right on the map line.
            let outer_r = if stop.is_station {
                match opts.lod {
                    RailwayLod::Low => 3.2,
                    RailwayLod::Medium => 2.6,
                    RailwayLod::High | RailwayLod::CloseUp3D => 2.2,
                }
            } else {
                match opts.lod {
                    RailwayLod::Low => 2.1,
                    RailwayLod::Medium => 1.75,
                    RailwayLod::High | RailwayLod::CloseUp3D => 1.45,
                }
            };
            let inner_r = outer_r * 0.56;

            let mut halo = Feature::from(Geometry::new(GeoValue::Polygon(vec![circle_ring(
                stop.pt, outer_r, proj,
            )])));
            halo.set_property("type", "transit stop halo");
            halo.set_property("style", style_str);
            out.push(halo);

            let mut dot = Feature::from(Geometry::new(GeoValue::Polygon(vec![circle_ring(
                stop.pt, inner_r, proj,
            )])));
            dot.set_property("type", "transit stop dot");
            dot.set_property("style", style_str);
            out.push(dot);
        } else if matches!(opts.lod, RailwayLod::High | RailwayLod::CloseUp3D) {
            // In Realistic street-level / 3D views, emit a flush low-profile boarding marker so
            // it never spawns a vertical obstruction in the middle of the rails.
            let r = if stop.is_station { 0.85 } else { 0.55 };
            let mut f = Feature::from(Geometry::new(GeoValue::Polygon(vec![circle_ring(
                stop.pt, r, proj,
            )])));
            f.set_property("type", "rail stop marker");
            if opts.emit_3d_attributes {
                f.set_property("base_height_m", 0.02);
                f.set_property("height_m", 0.02);
                f.set_property("material", "transit_sign");
            }
            out.push(f);
        }

        for f in &mut out[first_idx..] {
            f.set_property("railway_kind", kind_str);
            f.set_property("lod", lod_str);
            f.set_property("is_station", stop.is_station);
            if let Some(ref name) = stop.name {
                f.set_property("name", name.as_str());
            }
            if let Some(ref r) = stop.ref_code {
                f.set_property("ref", r.as_str());
            }
        }
    }
}
