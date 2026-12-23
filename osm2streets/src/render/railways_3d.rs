use geom::{PolyLine, Pt2D};

use super::railways::{
    append_oriented_rect, maybe_simplify, polyline_ribbon_flat, GpsProjector, ParallelSides,
    RailArm, RailwayLod, RailwayRenderOptions, RailwayStyle, RibbonSpine,
};
use super::railways_geojson::{push_flat_polygons, FlatPolygons, RailFeature};
use crate::railway::{
    RailwayElectrification, RailwayInfo, RailwayKind, RailwayPlatformInfo, RailwayStop,
};
use crate::{Intersection, IntersectionKind, LaneType, Road, StreetNetwork};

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
/// into flat contiguous `FlatPolygons` in a single O(V + S) linear pass — zero per-sleeper heap
/// allocations, zero trigonometry, zero earcut.
#[allow(clippy::too_many_arguments)]
pub(super) fn append_sleeper_and_fastener_rings(
    track: &PolyLine,
    spacing: f64,
    sleeper_length: f64,
    sleeper_width: f64,
    half_gauge: f64,
    proj: &GpsProjector,
    out_sleepers: &mut FlatPolygons,
    mut out_fasteners: Option<&mut FlatPolygons>,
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
    out_sleepers.reserve_rects(est_count);
    if let Some(ref mut fast) = out_fasteners {
        fast.reserve_rects(est_count * 2);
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

            if !proj.rounds() {
                let along0 = next_sleeper - dist_so_far;
                let [mut c_lon, mut c_lat] =
                    proj.project_xy_raw(p0.x() + ux * along0, p0.y() + uy * along0);
                let [step_lon, step_lat] = proj.delta_xy(ux * spacing, uy * spacing);

                let s0 = proj.delta_xy(-tx - nx, -ty - ny);
                let s1 = proj.delta_xy(tx - nx, ty - ny);
                let s2 = proj.delta_xy(tx + nx, ty + ny);
                let s3 = proj.delta_xy(-tx + nx, -ty + ny);

                if let Some(ref mut fast) = out_fasteners {
                    let [g_lon, g_lat] = proj.delta_xy(nx_u * half_gauge, ny_u * half_gauge);
                    let f0 = proj.delta_xy(-ftx - fnx, -fty - fny);
                    let f1 = proj.delta_xy(ftx - fnx, fty - fny);
                    let f2 = proj.delta_xy(ftx + fnx, fty + fny);
                    let f3 = proj.delta_xy(-ftx + fnx, -fty + fny);

                    let fl0 = [-g_lon + f0[0], -g_lat + f0[1]];
                    let fl1 = [-g_lon + f1[0], -g_lat + f1[1]];
                    let fl2 = [-g_lon + f2[0], -g_lat + f2[1]];
                    let fl3 = [-g_lon + f3[0], -g_lat + f3[1]];

                    let fr0 = [g_lon + f0[0], g_lat + f0[1]];
                    let fr1 = [g_lon + f1[0], g_lat + f1[1]];
                    let fr2 = [g_lon + f2[0], g_lat + f2[1]];
                    let fr3 = [g_lon + f3[0], g_lat + f3[1]];

                    while next_sleeper <= seg_end && next_sleeper < max_dist {
                        out_sleepers.push_rect(
                            [c_lon + s0[0], c_lat + s0[1]],
                            [c_lon + s1[0], c_lat + s1[1]],
                            [c_lon + s2[0], c_lat + s2[1]],
                            [c_lon + s3[0], c_lat + s3[1]],
                        );
                        fast.push_rect(
                            [c_lon + fl0[0], c_lat + fl0[1]],
                            [c_lon + fl1[0], c_lat + fl1[1]],
                            [c_lon + fl2[0], c_lat + fl2[1]],
                            [c_lon + fl3[0], c_lat + fl3[1]],
                        );
                        fast.push_rect(
                            [c_lon + fr0[0], c_lat + fr0[1]],
                            [c_lon + fr1[0], c_lat + fr1[1]],
                            [c_lon + fr2[0], c_lat + fr2[1]],
                            [c_lon + fr3[0], c_lat + fr3[1]],
                        );
                        c_lon += step_lon;
                        c_lat += step_lat;
                        next_sleeper += spacing;
                    }
                } else {
                    while next_sleeper <= seg_end && next_sleeper < max_dist {
                        out_sleepers.push_rect(
                            [c_lon + s0[0], c_lat + s0[1]],
                            [c_lon + s1[0], c_lat + s1[1]],
                            [c_lon + s2[0], c_lat + s2[1]],
                            [c_lon + s3[0], c_lat + s3[1]],
                        );
                        c_lon += step_lon;
                        c_lat += step_lat;
                        next_sleeper += spacing;
                    }
                }
            } else {
                while next_sleeper <= seg_end && next_sleeper < max_dist {
                    let along = next_sleeper - dist_so_far;
                    let cx = p0.x() + ux * along;
                    let cy = p0.y() + uy * along;

                    let c0 = proj.project_xy(cx - tx - nx, cy - ty - ny);
                    let c1 = proj.project_xy(cx + tx - nx, cy + ty - ny);
                    let c2 = proj.project_xy(cx + tx + nx, cy + ty + ny);
                    let c3 = proj.project_xy(cx - tx + nx, cy - ty + ny);
                    out_sleepers.push_rect(c0, c1, c2, c3);

                    if let Some(ref mut fast) = out_fasteners {
                        for side in [-1.0, 1.0] {
                            let fx = cx + nx_u * (side * half_gauge);
                            let fy = cy + ny_u * (side * half_gauge);

                            let p_0 = proj.project_xy(fx - ftx - fnx, fy - fty - fny);
                            let p_1 = proj.project_xy(fx + ftx - fnx, fy + fty - fny);
                            let p_2 = proj.project_xy(fx + ftx + fnx, fy + fty + fny);
                            let p_3 = proj.project_xy(fx - ftx + fnx, fy - fty + fny);
                            fast.push_rect(p_0, p_1, p_2, p_3);
                        }
                    }

                    next_sleeper += spacing;
                }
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
    track_spines: &[Option<RibbonSpine>],
    half_gauge: f64,
    rail_w: f64,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    let apron_w = 0.24;
    let apron_off = half_gauge + rail_w * 0.5 + apron_w * 0.5 + 0.04;
    let mut apron_polys = FlatPolygons::new();
    for spine in track_spines.iter().flatten() {
        for side in [-1.0, 1.0] {
            spine.append_offset_ring(side * apron_off, apron_w, proj, &mut apron_polys);
        }
    }
    push_flat_polygons(out, apron_polys, "tram apron", opts.batch_multi_polygons);
}

/// Appends concrete edging curbs flanking grassy tram / light-rail track beds (`surface=grass`).
pub(super) fn append_grass_borders(
    center_spine: &RibbonSpine,
    bed_width: f64,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    let border_w = 0.16;
    let border_off = bed_width / 2.0 + border_w * 0.5;
    let mut border_polys = FlatPolygons::new();
    for side in [-1.0, 1.0] {
        center_spine.append_offset_ring(side * border_off, border_w, proj, &mut border_polys);
    }
    push_flat_polygons(
        out,
        border_polys,
        "rail grass border",
        opts.batch_multi_polygons,
    );
}

/// Appends raised concrete safety parapets (plus rhythmic architectural pilasters at `CloseUp3D`)
/// along exterior edges of elevated railway bridges/viaducts, suppressing interior walls where
/// `bridge_sides` indicates an adjacent same-layer parallel bridge span.
#[allow(clippy::too_many_arguments)]
pub(super) fn append_bridge_parapets(
    center: &PolyLine,
    center_spine: &RibbonSpine,
    bed_width: f64,
    bridge_sides: ParallelSides,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    if bridge_sides.neg && bridge_sides.pos {
        return;
    }
    let parapet_w = 0.30;
    let parapet_off = bed_width / 2.0 + parapet_w * 0.45;
    let mut parapet_polys = FlatPolygons::new();
    if !bridge_sides.neg {
        center_spine.append_offset_ring(-parapet_off, parapet_w, proj, &mut parapet_polys);
    }
    if !bridge_sides.pos {
        center_spine.append_offset_ring(parapet_off, parapet_w, proj, &mut parapet_polys);
    }
    push_flat_polygons(
        out,
        parapet_polys,
        "rail bridge parapet",
        opts.batch_multi_polygons,
    );

    if opts.lod != RailwayLod::CloseUp3D {
        return;
    }

    // Trackside precast concrete signaling/power cable trough tucked inside each exterior parapet
    // wall (well outside sleeper ends) plus a continuous galvanized steel safety handrail atop the
    // parapet (1.12–1.20 m) for human-scale 3rd-person viaduct depth.
    let trough_w = 0.26;
    let trough_off = (parapet_off - parapet_w * 0.5 - trough_w * 0.5 - 0.02).max(0.5);
    let handrail_w = 0.08;
    let mut trough_polys = FlatPolygons::new();
    let mut handrail_polys = FlatPolygons::new();
    if !bridge_sides.neg {
        center_spine.append_offset_ring(-trough_off, trough_w, proj, &mut trough_polys);
        center_spine.append_offset_ring(-parapet_off, handrail_w, proj, &mut handrail_polys);
    }
    if !bridge_sides.pos {
        center_spine.append_offset_ring(trough_off, trough_w, proj, &mut trough_polys);
        center_spine.append_offset_ring(parapet_off, handrail_w, proj, &mut handrail_polys);
    }
    push_flat_polygons(
        out,
        trough_polys,
        "rail cable trough",
        opts.batch_multi_polygons,
    );

    // Rhythmic concrete pilasters every 12 m + steel handrail stanchion posts every 4 m in a
    // single O(V) pass along the viaduct centerline.
    let total_len = center.length().inner_meters();
    if total_len < 4.0 {
        push_flat_polygons(
            out,
            handrail_polys,
            "rail bridge handrail",
            opts.batch_multi_polygons,
        );
        return;
    }
    let post_spacing: f64 = 4.0;
    let first_d = 2.0_f64.min(total_len * 0.5);
    let max_d = (total_len - 1.5).max(first_d + 0.1);
    let pilaster_off = parapet_off + 0.08;
    let mut pilaster_polys = FlatPolygons::new();
    let mut post_polys = FlatPolygons::new();
    let mut dist_so_far = 0.0;
    let mut next_d = first_d;
    let mut step_idx: usize = 0;

    for pair in center.points().windows(2) {
        let (p0, p1) = (pair[0], pair[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let seg_len = dx.hypot(dy);
        if seg_len < 1e-6 {
            continue;
        }
        let seg_end = dist_so_far + seg_len;
        if next_d <= seg_end {
            let inv_len = 1.0 / seg_len;
            let ux = dx * inv_len;
            let uy = dy * inv_len;
            let nx = -uy;
            let ny = ux;
            while next_d <= seg_end && next_d <= max_d {
                let along = next_d - dist_so_far;
                let cx = p0.x() + ux * along;
                let cy = p0.y() + uy * along;
                let emit_pilaster = step_idx % 3 == 0;
                if !bridge_sides.neg {
                    if emit_pilaster {
                        let pt = Pt2D::new(cx - nx * pilaster_off, cy - ny * pilaster_off);
                        append_oriented_rect(pt, ux, uy, 0.46, 0.44, proj, &mut pilaster_polys);
                    }
                    let post_pt = Pt2D::new(cx - nx * parapet_off, cy - ny * parapet_off);
                    append_oriented_rect(post_pt, ux, uy, 0.07, 0.07, proj, &mut post_polys);
                }
                if !bridge_sides.pos {
                    if emit_pilaster {
                        let pt = Pt2D::new(cx + nx * pilaster_off, cy + ny * pilaster_off);
                        append_oriented_rect(pt, ux, uy, 0.46, 0.44, proj, &mut pilaster_polys);
                    }
                    let post_pt = Pt2D::new(cx + nx * parapet_off, cy + ny * parapet_off);
                    append_oriented_rect(post_pt, ux, uy, 0.07, 0.07, proj, &mut post_polys);
                }
                next_d += post_spacing;
                step_idx += 1;
            }
        }
        dist_so_far = seg_end;
        if next_d > max_d {
            break;
        }
    }
    push_flat_polygons(
        out,
        pilaster_polys,
        "rail bridge pilaster",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        post_polys,
        "rail bridge post",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        handrail_polys,
        "rail bridge handrail",
        opts.batch_multi_polygons,
    );
}

/// Appends overhead catenary contact wires (5.45 m elevation) and, on non-embedded corridors,
/// an upper messenger wire (6.08 m), concrete mast footings, steel H-beam masts (6.4 m), and
/// two-level cantilever brackets (5.55 m registration arm + 6.10 m upper stay) — automatically
/// placing masts on exterior corridor edges or upgrading standalone multi-track ways (`tracks>=2`)
/// to 2-mast portal gantries.
#[allow(clippy::too_many_arguments)]
pub(super) fn append_catenary_features(
    center: &PolyLine,
    track_centers: &[PolyLine],
    track_spines: &[Option<RibbonSpine>],
    bed_width: f64,
    info: &RailwayInfo,
    corridor_sides: ParallelSides,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    // 1. Overhead contact wire centered above each track (drawn for both streetcars and open rail).
    let mut wire_polys = FlatPolygons::new();
    for spine in track_spines.iter().flatten() {
        spine.append_centered_ring(0.055, proj, &mut wire_polys);
    }
    push_flat_polygons(out, wire_polys, "catenary wire", opts.batch_multi_polygons);

    // 2. Embedded streetcars get transverse overhead span wires + suspension hanger clamps at
    // CloseUp3D (instead of trackside poles that would land in driving lanes).
    if info.embedded {
        if opts.lod == RailwayLod::CloseUp3D {
            append_embedded_catenary_spans(center, 7.2, proj, opts, out);
        }
        return;
    }

    let mut messenger_polys = FlatPolygons::new();
    for spine in track_spines.iter().flatten() {
        spine.append_centered_ring(0.038, proj, &mut messenger_polys);
    }
    push_flat_polygons(
        out,
        messenger_polys,
        "catenary messenger",
        opts.batch_multi_polygons,
    );

    // At CloseUp3D, stitch the contact wire (5.45 m) and upper messenger wire (6.08 m) together
    // with vertical dropper wires every 7.0 m using zero-alloc affine GPS stepping.
    if opts.lod == RailwayLod::CloseUp3D {
        let spacing: f64 = 7.0;
        let half_w: f64 = 0.024;
        let mut dropper_polys = FlatPolygons::new();
        for track in track_centers {
            let total_len = track.length().inner_meters();
            if total_len < 4.0 {
                continue;
            }
            let first_d = (spacing * 0.5).min(total_len * 0.5);
            let max_d = (total_len - 1.5).max(first_d + 0.05);
            let est = ((max_d - first_d) / spacing).ceil().max(0.0) as usize + 1;
            dropper_polys.reserve_rects(est);

            let mut dist_so_far = 0.0;
            let mut next_d = first_d;
            for pair in track.points().windows(2) {
                let (p0, p1) = (pair[0], pair[1]);
                let dx = p1.x() - p0.x();
                let dy = p1.y() - p0.y();
                let seg_len = dx.hypot(dy);
                if seg_len < 1e-6 {
                    continue;
                }
                let seg_end = dist_so_far + seg_len;
                if next_d <= seg_end {
                    let inv_len = 1.0 / seg_len;
                    let ux = dx * inv_len;
                    let uy = dy * inv_len;
                    let nx_u = -uy;
                    let ny_u = ux;
                    let tx = ux * half_w;
                    let ty = uy * half_w;
                    let nx = nx_u * half_w;
                    let ny = ny_u * half_w;

                    if !proj.rounds() {
                        let along0 = next_d - dist_so_far;
                        let [mut c_lon, mut c_lat] =
                            proj.project_xy_raw(p0.x() + ux * along0, p0.y() + uy * along0);
                        let [step_lon, step_lat] = proj.delta_xy(ux * spacing, uy * spacing);
                        let d0 = proj.delta_xy(-tx - nx, -ty - ny);
                        let d1 = proj.delta_xy(tx - nx, ty - ny);
                        let d2 = proj.delta_xy(tx + nx, ty + ny);
                        let d3 = proj.delta_xy(-tx + nx, -ty + ny);
                        while next_d <= seg_end && next_d <= max_d {
                            dropper_polys.push_rect(
                                [c_lon + d0[0], c_lat + d0[1]],
                                [c_lon + d1[0], c_lat + d1[1]],
                                [c_lon + d2[0], c_lat + d2[1]],
                                [c_lon + d3[0], c_lat + d3[1]],
                            );
                            c_lon += step_lon;
                            c_lat += step_lat;
                            next_d += spacing;
                        }
                    } else {
                        while next_d <= seg_end && next_d <= max_d {
                            let along = next_d - dist_so_far;
                            let cx = p0.x() + ux * along;
                            let cy = p0.y() + uy * along;
                            dropper_polys.push_rect(
                                proj.project_xy(cx - tx - nx, cy - ty - ny),
                                proj.project_xy(cx + tx - nx, cy + ty - ny),
                                proj.project_xy(cx + tx + nx, cy + ty + ny),
                                proj.project_xy(cx - tx + nx, cy - ty + ny),
                            );
                            next_d += spacing;
                        }
                    }
                }
                dist_so_far = seg_end;
                if next_d > max_d {
                    break;
                }
            }
        }
        push_flat_polygons(
            out,
            dropper_polys,
            "catenary dropper",
            opts.batch_multi_polygons,
        );
    }

    // Interior tracks sandwiched on both sides by parallel tracks/platforms rely on exterior
    // cross-span supports rather than planting steel H-beams inside the narrow inter-track cess.
    if corridor_sides.neg && corridor_sides.pos {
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
    let is_portal = track_spines.len() >= 2 && !corridor_sides.neg && !corridor_sides.pos;
    // Place single-sided cantilever mast on the exterior (unoccupied) side.
    let mast_side: f64 = if corridor_sides.pos { -1.0 } else { 1.0 };

    let far_reach = if track_spines.len() > 1 {
        bed_width / 2.0 - 0.35
    } else {
        0.30
    };
    let arm_len = if is_portal {
        mast_offset * 2.0 + 0.24
    } else {
        mast_offset + far_reach + 0.12
    };
    let arm_center_offset = if is_portal {
        0.0
    } else {
        mast_side * (mast_offset - far_reach) * 0.5
    };

    let mut base_polys = FlatPolygons::new();
    let mut mast_polys = FlatPolygons::new();
    let mut arm_polys = FlatPolygons::new();
    let mut stay_polys = FlatPolygons::new();
    let mut insulator_polys = FlatPolygons::new();
    let emit_insulators = opts.lod == RailwayLod::CloseUp3D;
    let ins_offset = (mast_offset - 0.36).max(0.4);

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
            let nx = -uy;
            let ny = ux;

            while next_mast <= seg_end && next_mast <= max_dist {
                let along = next_mast - dist_so_far;
                let cx = p0.x() + ux * along;
                let cy = p0.y() + uy * along;

                if is_portal {
                    for side in [-1.0, 1.0] {
                        let mast_pt = Pt2D::new(
                            cx + nx * (side * mast_offset),
                            cy + ny * (side * mast_offset),
                        );
                        append_oriented_rect(mast_pt, ux, uy, 0.48, 0.48, proj, &mut base_polys);
                        append_oriented_rect(mast_pt, ux, uy, 0.26, 0.26, proj, &mut mast_polys);
                        if emit_insulators {
                            let ins_pt = Pt2D::new(
                                cx + nx * (side * ins_offset),
                                cy + ny * (side * ins_offset),
                            );
                            append_oriented_rect(
                                ins_pt,
                                ux,
                                uy,
                                0.28,
                                0.18,
                                proj,
                                &mut insulator_polys,
                            );
                        }
                    }
                } else {
                    let mast_pt = Pt2D::new(
                        cx + nx * (mast_side * mast_offset),
                        cy + ny * (mast_side * mast_offset),
                    );
                    append_oriented_rect(mast_pt, ux, uy, 0.48, 0.48, proj, &mut base_polys);
                    append_oriented_rect(mast_pt, ux, uy, 0.26, 0.26, proj, &mut mast_polys);
                    if emit_insulators {
                        let ins_pt = Pt2D::new(
                            cx + nx * (mast_side * ins_offset),
                            cy + ny * (mast_side * ins_offset),
                        );
                        append_oriented_rect(
                            ins_pt,
                            ux,
                            uy,
                            0.28,
                            0.18,
                            proj,
                            &mut insulator_polys,
                        );
                    }
                }

                let arm_pt = Pt2D::new(cx + nx * arm_center_offset, cy + ny * arm_center_offset);
                append_oriented_rect(arm_pt, ux, uy, arm_len, 0.13, proj, &mut arm_polys);
                append_oriented_rect(arm_pt, ux, uy, arm_len, 0.09, proj, &mut stay_polys);

                next_mast += mast_spacing;
            }
        }
        dist_so_far = seg_end;
        if next_mast > max_dist {
            break;
        }
    }

    push_flat_polygons(out, base_polys, "catenary base", opts.batch_multi_polygons);
    push_flat_polygons(out, mast_polys, "catenary mast", opts.batch_multi_polygons);
    push_flat_polygons(out, arm_polys, "catenary arm", opts.batch_multi_polygons);
    push_flat_polygons(out, stay_polys, "catenary stay", opts.batch_multi_polygons);
    push_flat_polygons(
        out,
        insulator_polys,
        "catenary insulator",
        opts.batch_multi_polygons,
    );
}

/// Appends transverse overhead trolley span wires (5.56 m) and dark suspension hanger clamps
/// (5.44–5.62 m) every ~24 m along embedded streetcar avenues at `CloseUp3D`.
pub(super) fn append_embedded_catenary_spans(
    center: &PolyLine,
    span_width: f64,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    let total_len = center.length().inner_meters();
    if total_len < 5.0 {
        return;
    }
    let spacing: f64 = 24.0;
    let first_d = (spacing * 0.35).min(total_len * 0.5);
    let max_d = (total_len - 2.0).max(first_d + 0.1);

    let mut span_polys = FlatPolygons::new();
    let mut hanger_polys = FlatPolygons::new();
    let mut dist_so_far = 0.0;
    let mut next_d = first_d;

    for pair in center.points().windows(2) {
        let (p0, p1) = (pair[0], pair[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let seg_len = dx.hypot(dy);
        if seg_len < 1e-6 {
            continue;
        }
        let seg_end = dist_so_far + seg_len;
        if next_d <= seg_end {
            let inv_len = 1.0 / seg_len;
            let ux = dx * inv_len;
            let uy = dy * inv_len;
            while next_d <= seg_end && next_d <= max_d {
                let along = next_d - dist_so_far;
                let pt = Pt2D::new(p0.x() + ux * along, p0.y() + uy * along);
                append_oriented_rect(pt, ux, uy, span_width, 0.045, proj, &mut span_polys);
                append_oriented_rect(pt, ux, uy, 0.18, 0.16, proj, &mut hanger_polys);
                next_d += spacing;
            }
        }
        dist_so_far = seg_end;
        if next_d > max_d {
            break;
        }
    }

    push_flat_polygons(out, span_polys, "catenary span", opts.batch_multi_polygons);
    push_flat_polygons(
        out,
        hanger_polys,
        "catenary hanger",
        opts.batch_multi_polygons,
    );
}

/// Appends ceramic insulator pedestals every ~3.2 m beneath 3rd-rail (and center 4th-rail)
/// conductor rails at `CloseUp3D` using affine GPS stepping (zero per-insulator heap allocations).
pub(super) fn append_third_rail_insulators(
    track_centers: &[PolyLine],
    side_offset: f64,
    include_center_fourth: bool,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    let spacing: f64 = 3.2;
    let half_across = 0.13;
    let half_along = 0.10;
    let mut ins_polys = FlatPolygons::new();

    for track in track_centers {
        let total_len = track.length().inner_meters();
        if total_len < 1.2 {
            continue;
        }
        let first_d = 0.65_f64.min(total_len * 0.25);
        let max_d = total_len - first_d;
        if first_d >= max_d {
            continue;
        }
        let est = ((max_d - first_d) / spacing).ceil().max(0.0) as usize + 1;
        ins_polys.reserve_rects(if include_center_fourth { est * 2 } else { est });

        let mut dist_so_far = 0.0;
        let mut next_d = first_d;
        for pair in track.points().windows(2) {
            let (p0, p1) = (pair[0], pair[1]);
            let dx = p1.x() - p0.x();
            let dy = p1.y() - p0.y();
            let seg_len = dx.hypot(dy);
            if seg_len < 1e-6 {
                continue;
            }
            let seg_end = dist_so_far + seg_len;
            if next_d <= seg_end {
                let inv_len = 1.0 / seg_len;
                let ux = dx * inv_len;
                let uy = dy * inv_len;
                let nx_u = -uy;
                let ny_u = ux;
                let tx = ux * half_along;
                let ty = uy * half_along;
                let nx = nx_u * half_across;
                let ny = ny_u * half_across;

                if !proj.rounds() {
                    let along0 = next_d - dist_so_far;
                    let [mut c_lon, mut c_lat] =
                        proj.project_xy_raw(p0.x() + ux * along0, p0.y() + uy * along0);
                    let [step_lon, step_lat] = proj.delta_xy(ux * spacing, uy * spacing);
                    let [off_lon, off_lat] = proj.delta_xy(nx_u * side_offset, ny_u * side_offset);
                    let i0 = proj.delta_xy(-tx - nx, -ty - ny);
                    let i1 = proj.delta_xy(tx - nx, ty - ny);
                    let i2 = proj.delta_xy(tx + nx, ty + ny);
                    let i3 = proj.delta_xy(-tx + nx, -ty + ny);

                    let s0 = [off_lon + i0[0], off_lat + i0[1]];
                    let s1 = [off_lon + i1[0], off_lat + i1[1]];
                    let s2 = [off_lon + i2[0], off_lat + i2[1]];
                    let s3 = [off_lon + i3[0], off_lat + i3[1]];

                    while next_d <= seg_end && next_d <= max_d {
                        ins_polys.push_rect(
                            [c_lon + s0[0], c_lat + s0[1]],
                            [c_lon + s1[0], c_lat + s1[1]],
                            [c_lon + s2[0], c_lat + s2[1]],
                            [c_lon + s3[0], c_lat + s3[1]],
                        );
                        if include_center_fourth {
                            ins_polys.push_rect(
                                [c_lon + i0[0], c_lat + i0[1]],
                                [c_lon + i1[0], c_lat + i1[1]],
                                [c_lon + i2[0], c_lat + i2[1]],
                                [c_lon + i3[0], c_lat + i3[1]],
                            );
                        }
                        c_lon += step_lon;
                        c_lat += step_lat;
                        next_d += spacing;
                    }
                } else {
                    while next_d <= seg_end && next_d <= max_d {
                        let along = next_d - dist_so_far;
                        let cx = p0.x() + ux * along;
                        let cy = p0.y() + uy * along;
                        let sx = cx + nx_u * side_offset;
                        let sy = cy + ny_u * side_offset;
                        ins_polys.push_rect(
                            proj.project_xy(sx - tx - nx, sy - ty - ny),
                            proj.project_xy(sx + tx - nx, sy + ty - ny),
                            proj.project_xy(sx + tx + nx, sy + ty + ny),
                            proj.project_xy(sx - tx + nx, sy - ty + ny),
                        );
                        if include_center_fourth {
                            ins_polys.push_rect(
                                proj.project_xy(cx - tx - nx, cy - ty - ny),
                                proj.project_xy(cx + tx - nx, cy + ty - ny),
                                proj.project_xy(cx + tx + nx, cy + ty + ny),
                                proj.project_xy(cx - tx + nx, cy - ty + ny),
                            );
                        }
                        next_d += spacing;
                    }
                }
            }
            dist_so_far = seg_end;
            if next_d > max_d {
                break;
            }
        }
    }

    push_flat_polygons(
        out,
        ins_polys,
        "third rail insulator",
        opts.batch_multi_polygons,
    );
}

/// Appends terminus buffer stops with red impact crossbeam plus, at `High`/`CloseUp3D`,
/// twin steel A-frame bracing struts and forward rubber/steel buffer pads.
pub(super) fn append_buffer_stops(
    arm: &RailArm<'_>,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    let half_gauge = arm.info.gauge_meters * 0.5;
    let stop_len = arm.info.gauge_meters + 0.45;
    let stop_thick = if opts.lod == RailwayLod::CloseUp3D {
        0.30
    } else {
        0.40
    };
    let detailed_frame = matches!(opts.lod, RailwayLod::High | RailwayLod::CloseUp3D);
    let detailed_pads = opts.lod == RailwayLod::CloseUp3D;

    let mut frame_polys = FlatPolygons::new();
    let mut stop_polys = FlatPolygons::new();
    let mut pad_polys = FlatPolygons::new();

    for &(pt, (ux, uy)) in &arm.tracks {
        let nx = -uy;
        let ny = ux;
        let beam_pt = Pt2D::new(pt.x() + ux * 0.28, pt.y() + uy * 0.28);
        append_oriented_rect(beam_pt, ux, uy, stop_len, stop_thick, proj, &mut stop_polys);

        if detailed_frame {
            let brace_center = Pt2D::new(pt.x() + ux * 0.92, pt.y() + uy * 0.92);
            for side in [-1.0, 1.0] {
                let leg_pt = Pt2D::new(
                    brace_center.x() + nx * (side * half_gauge),
                    brace_center.y() + ny * (side * half_gauge),
                );
                append_oriented_rect(leg_pt, ux, uy, 0.18, 1.12, proj, &mut frame_polys);
            }
        }

        if detailed_pads {
            let pad_center = Pt2D::new(pt.x() + ux * 0.04, pt.y() + uy * 0.04);
            let pad_off = half_gauge * 0.64;
            for side in [-1.0, 1.0] {
                let p = Pt2D::new(
                    pad_center.x() + nx * (side * pad_off),
                    pad_center.y() + ny * (side * pad_off),
                );
                append_oriented_rect(p, ux, uy, 0.30, 0.22, proj, &mut pad_polys);
            }
        }
    }

    push_flat_polygons(
        out,
        frame_polys,
        "rail buffer frame",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        stop_polys,
        "rail buffer stop",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(out, pad_polys, "rail buffer pad", opts.batch_multi_polygons);
}

/// Appends check/guard rails, a tapered manganese-steel frog nose casting, and a trackside
/// point-machine actuator box + throw rod inside a 3+ arm pure-railway turnout.
#[allow(clippy::too_many_arguments)]
pub(super) fn append_switch_details(
    curves: &[PolyLine],
    half_gauge: f64,
    rail_w: f64,
    proj: &GpsProjector,
    guard_polys: &mut FlatPolygons,
    frog_polys: &mut FlatPolygons,
    switch_box_polys: &mut FlatPolygons,
    switch_rod_polys: &mut FlatPolygons,
) {
    let guard_w = (rail_w * 0.70).clamp(0.055, 0.085);
    let guard_off = (half_gauge - rail_w * 0.5 - 0.07).max(0.15);

    for curve in curves {
        let len = curve.length().inner_meters();
        if len < 3.0 {
            continue;
        }
        let d_start = len * 0.26;
        let d_end = len * 0.74;
        if let Some(sub) = extract_sub_polyline(curve, d_start, d_end) {
            if let Some(spine) = RibbonSpine::from_polyline(&sub) {
                for side in [-1.0, 1.0] {
                    spine.append_offset_ring(side * guard_off, guard_w, proj, guard_polys);
                }
            }
        }
    }

    if curves.len() >= 2 {
        let c0 = &curves[0];
        let c1 = &curves[1];
        if let Some((frog_pt, ux, uy)) = estimate_frog_nose(c0, c1, half_gauge) {
            append_tapered_frog(frog_pt, ux, uy, proj, frog_polys);
        }
        if let Some((blade_pt, ux, uy, box_side, _toe_sign)) = estimate_switch_point_machine(c0, c1)
        {
            let nx = -uy;
            let ny = ux;
            let box_off = half_gauge + 0.92;
            let box_pt = Pt2D::new(
                blade_pt.x() + nx * (box_side * box_off),
                blade_pt.y() + ny * (box_side * box_off),
            );
            append_oriented_rect(box_pt, ux, uy, 0.54, 0.86, proj, switch_box_polys);

            let rod_len = box_off + half_gauge * 0.7;
            let rod_center_off = box_side * (box_off * 0.5 - half_gauge * 0.15);
            let rod_pt = Pt2D::new(
                blade_pt.x() + nx * rod_center_off,
                blade_pt.y() + ny * rod_center_off,
            );
            append_oriented_rect(rod_pt, ux, uy, rod_len, 0.11, proj, switch_rod_polys);
        }
    }
}

/// Appends a 5-part 3D trackside color-light railway signal assembly (concrete plinth, steel mast,
/// matte-black hooded vertical signal head, glowing green lower aspect, and unlit dark-ruby upper
/// aspect) guarding the approach side of a turnout at `CloseUp3D`.
pub(super) fn append_switch_signal(
    curves: &[PolyLine],
    half_gauge: f64,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    if curves.len() < 2 {
        return;
    }
    let Some((blade_pt, ux, uy, box_side, toe_sign)) =
        estimate_switch_point_machine(&curves[0], &curves[1])
    else {
        return;
    };

    // Approach direction facing oncoming trains entering the switch toe.
    let front_x = toe_sign * ux;
    let front_y = toe_sign * uy;
    let nx = -uy;
    let ny = ux;

    // Position the signal 1.55 m upstream of the point machine on the same safe exterior side
    // so it stays well clear of both the rails and the actuator housing.
    let sig_off = half_gauge + 1.05;
    let sig_pt = Pt2D::new(
        blade_pt.x() + front_x * 1.55 + nx * (box_side * sig_off),
        blade_pt.y() + front_y * 1.55 + ny * (box_side * sig_off),
    );

    let mut base_polys = FlatPolygons::new();
    let mut post_polys = FlatPolygons::new();
    let mut head_polys = FlatPolygons::new();
    let mut green_polys = FlatPolygons::new();
    let mut aspect_polys = FlatPolygons::new();

    append_oriented_rect(sig_pt, ux, uy, 0.38, 0.38, proj, &mut base_polys);
    append_oriented_rect(sig_pt, ux, uy, 0.15, 0.15, proj, &mut post_polys);

    let head_pt = Pt2D::new(sig_pt.x() + front_x * 0.06, sig_pt.y() + front_y * 0.06);
    append_oriented_rect(head_pt, ux, uy, 0.38, 0.24, proj, &mut head_polys);

    let lens_pt = Pt2D::new(sig_pt.x() + front_x * 0.17, sig_pt.y() + front_y * 0.17);
    append_oriented_rect(lens_pt, ux, uy, 0.22, 0.10, proj, &mut green_polys);
    append_oriented_rect(lens_pt, ux, uy, 0.22, 0.10, proj, &mut aspect_polys);

    push_flat_polygons(out, base_polys, "rail signal base", opts.batch_multi_polygons);
    push_flat_polygons(out, post_polys, "rail signal post", opts.batch_multi_polygons);
    push_flat_polygons(out, head_polys, "rail signal head", opts.batch_multi_polygons);
    push_flat_polygons(
        out,
        green_polys,
        "rail signal green",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        aspect_polys,
        "rail signal aspect",
        opts.batch_multi_polygons,
    );
}

/// Appends hollow 3D concrete tunnel portal arches (two side piers + elevated overhead lintel)
/// wherever an underground tunnel arm transitions to an open-air rail arm.
pub(super) fn append_tunnel_portals(
    arms: &[RailArm<'_>],
    proj: &GpsProjector,
    pier_polys: &mut FlatPolygons,
    lintel_polys: &mut FlatPolygons,
) {
    let has_tunnel = arms.iter().any(|a| a.info.is_tunnel);
    let has_open = arms.iter().any(|a| !a.info.is_tunnel);
    if !has_tunnel || !has_open {
        return;
    }

    for arm in arms {
        if !arm.info.is_tunnel || arm.tracks.is_empty() {
            continue;
        }
        let n = arm.tracks.len();
        let (p_left, d_left) = arm.tracks[0];
        let (p_right, _) = arm.tracks[n - 1];
        let mid = Pt2D::new(
            (p_left.x() + p_right.x()) * 0.5,
            (p_left.y() + p_right.y()) * 0.5,
        );
        let (ux, uy) = d_left;
        let nx = -uy;
        let ny = ux;
        let track_span = p_left.dist_to(p_right).inner_meters();
        let clear_half = track_span * 0.5 + arm.info.gauge_meters * 0.5 + 0.95;
        let pier_w = 0.65;
        let portal_depth = 0.85;

        for side in [-1.0, 1.0] {
            let pier_off = clear_half + pier_w * 0.5;
            let pier_pt = Pt2D::new(
                mid.x() + nx * (side * pier_off),
                mid.y() + ny * (side * pier_off),
            );
            append_oriented_rect(pier_pt, ux, uy, pier_w, portal_depth, proj, pier_polys);
        }

        let lintel_span = (clear_half + pier_w) * 2.0;
        append_oriented_rect(
            mid,
            ux,
            uy,
            lintel_span,
            portal_depth + 0.10,
            proj,
            lintel_polys,
        );
    }
}

/// Appends 3D grade-crossing signal mast assemblies (pedestal base, slender mast, dark twin-lamp
/// signal head, protruding crimson warning lamps, top crossbuck bar, plus CloseUp3D gate motor
/// housing & raised red/white barrier boom) at rail-road crossings.
pub(super) fn append_crossing_posts(
    arms: &[RailArm<'_>],
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    let mut base_polys = FlatPolygons::new();
    let mut post_polys = FlatPolygons::new();
    let mut head_polys = FlatPolygons::new();
    let mut light_polys = FlatPolygons::new();
    let mut crossbuck_polys = FlatPolygons::new();
    let mut gate_box_polys = FlatPolygons::new();
    let mut barrier_polys = FlatPolygons::new();
    let mut barrier_stripe_polys = FlatPolygons::new();
    let draw_gates = opts.lod == RailwayLod::CloseUp3D;

    let mut emit_signal = |post_pt: Pt2D, ux: f64, uy: f64, out_nx: f64, out_ny: f64| {
        append_oriented_rect(post_pt, ux, uy, 0.44, 0.44, proj, &mut base_polys);
        append_oriented_rect(post_pt, ux, uy, 0.15, 0.15, proj, &mut post_polys);
        // Signal bar and crossbuck face oncoming road traffic (wide along track `(ux, uy)`) while
        // wrapping cleanly outside the 0.15 m mast so they stay visible from every angle.
        append_oriented_rect(post_pt, ux, uy, 0.22, 0.88, proj, &mut head_polys);
        for side in [-1.0, 1.0] {
            let lamp_pt = Pt2D::new(
                post_pt.x() + ux * (side * 0.27),
                post_pt.y() + uy * (side * 0.27),
            );
            append_oriented_rect(lamp_pt, ux, uy, 0.30, 0.22, proj, &mut light_polys);
        }
        append_oriented_rect(post_pt, ux, uy, 0.20, 0.98, proj, &mut crossbuck_polys);

        if draw_gates {
            // Waist-height gate motor housing + raised (open) red-and-white crossing barrier boom
            // tucked cleanly on the outward side of the mast so it never obstructs traffic lanes.
            let box_pt = Pt2D::new(post_pt.x() + out_nx * 0.18, post_pt.y() + out_ny * 0.18);
            append_oriented_rect(box_pt, ux, uy, 0.30, 0.34, proj, &mut gate_box_polys);
            let arm_pt = Pt2D::new(post_pt.x() + out_nx * 0.34, post_pt.y() + out_ny * 0.34);
            append_oriented_rect(arm_pt, ux, uy, 0.10, 0.12, proj, &mut barrier_polys);
            append_oriented_rect(arm_pt, ux, uy, 0.12, 0.14, proj, &mut barrier_stripe_polys);
        }
    };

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

        let (ux, uy) = d_right;
        let nx = -uy;
        let ny = ux;
        let post_pt = Pt2D::new(
            p_right.x() - ux * 0.65 + nx * half_clear,
            p_right.y() - uy * 0.65 + ny * half_clear,
        );
        emit_signal(post_pt, ux, uy, nx, ny);

        if n > 1 {
            let (lux, luy) = d_left;
            let lnx = luy;
            let lny = -lux;
            let left_pt = Pt2D::new(
                p_left.x() - lux * 0.65 + lnx * half_clear,
                p_left.y() - luy * 0.65 + lny * half_clear,
            );
            emit_signal(left_pt, lux, luy, lnx, lny);
        }
    }

    push_flat_polygons(out, base_polys, "rail crossing base", opts.batch_multi_polygons);
    push_flat_polygons(out, post_polys, "rail crossing post", opts.batch_multi_polygons);
    push_flat_polygons(
        out,
        gate_box_polys,
        "rail crossing gate box",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        barrier_polys,
        "rail crossing barrier",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        barrier_stripe_polys,
        "rail crossing barrier stripe",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(out, head_polys, "rail crossing head", opts.batch_multi_polygons);
    push_flat_polygons(out, light_polys, "rail crossing light", opts.batch_multi_polygons);
    push_flat_polygons(
        out,
        crossbuck_polys,
        "rail crossing crossbuck",
        opts.batch_multi_polygons,
    );
}

/// Appends 3D pedestrian rail/tram crossing safety bollards (with safety-yellow reflective collars)
/// and waist-high approach guardrails flanking the outer corners of pedestrian rail crossings so
/// the walkway center remains unobstructed while fencing the adjacent track ballast.
pub(super) fn append_pedestrian_crossing_bollards(
    arms: &[RailArm<'_>],
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    let mut bollard_polys = FlatPolygons::new();
    let mut cap_polys = FlatPolygons::new();
    let mut guardrail_polys = FlatPolygons::new();

    for arm in arms {
        if arm.info.embedded || arm.info.kind == RailwayKind::Monorail || arm.tracks.is_empty() {
            continue;
        }
        let n = arm.tracks.len();
        let (p_left, d_left) = arm.tracks[0];
        let (p_right, d_right) = arm.tracks[n - 1];
        let deck_half = (arm.info.gauge_meters + 0.90) * 0.5;

        let sides = [
            (p_left, d_left, (d_left.1, -d_left.0)),
            (p_right, d_right, (-d_right.1, d_right.0)),
        ];
        for (edge_pt, (ux, uy), (nx, ny)) in sides {
            // Pull back slightly along `-u` so bollards sit right on the outer crosswalk border.
            let base_x = edge_pt.x() - ux * 0.16;
            let base_y = edge_pt.y() - uy * 0.16;

            let inner_off = deck_half + 0.34;
            let outer_off = deck_half + 1.18;
            let inner_pt = Pt2D::new(base_x + nx * inner_off, base_y + ny * inner_off);
            let outer_pt = Pt2D::new(base_x + nx * outer_off, base_y + ny * outer_off);
            let rail_pt = Pt2D::new(
                base_x + nx * ((inner_off + outer_off) * 0.5),
                base_y + ny * ((inner_off + outer_off) * 0.5),
            );

            append_oriented_rect(inner_pt, ux, uy, 0.15, 0.15, proj, &mut bollard_polys);
            append_oriented_rect(inner_pt, ux, uy, 0.17, 0.17, proj, &mut cap_polys);
            append_oriented_rect(outer_pt, ux, uy, 0.12, 0.12, proj, &mut bollard_polys);
            // Guardrail spans across-track (`nx, ny`, which is `length` in `append_oriented_rect`).
            append_oriented_rect(rail_pt, ux, uy, 0.94, 0.08, proj, &mut guardrail_polys);
        }
    }

    push_flat_polygons(
        out,
        bollard_polys,
        "rail crossing bollard",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        cap_polys,
        "rail crossing bollard cap",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        guardrail_polys,
        "rail crossing guardrail",
        opts.batch_multi_polygons,
    );
}

/// Stamps physical 3D extrusion elevations (`base_height_m`, `height_m`) and PBR-friendly
/// `material` tags onto every feature in `features`.
pub(super) fn stamp_3d_attributes(features: &mut [RailFeature], is_flush: bool) {
    for f in features {
        let (base_h, height, material) = elevation_and_material(f.feature_type, is_flush);
        f.base_height_m = Some(base_h);
        f.height_m = Some(height);
        f.material = Some(material);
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
        "rail bridge pilaster" => (0.18, 0.78, "concrete_wall"),
        "rail bridge post" => (0.86, 0.32, "galvanized_steel"),
        "rail bridge handrail" => (1.12, 0.08, "galvanized_steel"),
        "rail cable trough" => (0.18, 0.14, "concrete_wall"),
        "rail tunnel portal pier" => (0.00, 4.80, "concrete_wall"),
        "rail tunnel portal lintel" => (3.85, 0.95, "concrete_wall"),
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
        "rail switch box" => (0.10, 0.36, "switch_box"),
        "rail switch rod" => (0.19, 0.06, "dark_steel"),
        "rail signal base" => (0.00, 0.34, "concrete_wall"),
        "rail signal post" => (0.34, 2.76, "galvanized_steel"),
        "rail signal head" => (2.34, 1.06, "dark_steel"),
        "rail signal green" => (2.50, 0.24, "signal_green"),
        "rail signal aspect" => (2.96, 0.24, "signal_off"),
        "third rail insulator" => (0.10, 0.14, "ceramic"),
        "third rail" => (0.16, 0.16, "conductor_steel"),
        "funicular cable" => (0.19, 0.05, "steel_cable"),
        "monorail beam" => (0.00, 1.25, "concrete"),
        "rail buffer frame" => (0.19, 0.78, "weathered_steel"),
        "rail buffer stop" => (0.22, 0.92, "painted_steel_red"),
        "rail buffer pad" => (0.78, 0.30, "dark_steel"),
        "rail crossing base" => (0.00, 0.42, "concrete_wall"),
        "rail crossing post" => (0.42, 2.88, "painted_steel"),
        "rail crossing gate box" => (0.88, 0.42, "dark_steel"),
        "rail crossing barrier" => (1.12, 2.85, "signal_red"),
        "rail crossing barrier stripe" => (2.00, 0.85, "painted_steel"),
        "rail crossing head" => (2.34, 0.38, "dark_steel"),
        "rail crossing light" => (2.41, 0.24, "signal_red"),
        "rail crossing crossbuck" => (2.88, 0.24, "painted_steel"),
        "rail crossing bollard" => (0.00, 0.96, "dark_steel"),
        "rail crossing bollard cap" => (0.78, 0.14, "tactile_yellow"),
        "rail crossing guardrail" => (0.76, 0.08, "galvanized_steel"),
        "catenary base" => (0.00, 0.36, "concrete_wall"),
        "catenary mast" => (0.36, 6.04, "galvanized_steel"),
        "catenary arm" => (5.55, 0.13, "galvanized_steel"),
        "catenary stay" => (6.10, 0.10, "galvanized_steel"),
        "catenary span" => (5.56, 0.04, "steel_cable"),
        "catenary hanger" => (5.44, 0.18, "dark_steel"),
        "catenary dropper" => (5.45, 0.63, "steel_cable"),
        "catenary insulator" => (5.48, 0.24, "ceramic"),
        "catenary wire" => (5.45, 0.05, "copper_wire"),
        "catenary messenger" => (6.08, 0.04, "copper_wire"),
        "rail low" => (0.02, 0.08, "steel"),
        "rail map bridge deck" => (0.005, 0.008, "map_casing"),
        "rail map casing"
        | "tram map casing"
        | "transit map halo"
        | "rail map bridge"
        | "rail map crossing halo" => (0.01, 0.01, "map_casing"),
        "rail map line" | "tram map line" | "transit map line" => (0.02, 0.015, "map_line"),
        "rail map dash"
        | "rail map tick"
        | "tram map tick"
        | "rail map terminus"
        | "rail map crossing"
        | "transit map highlight" => (0.035, 0.015, "map_accent"),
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

/// Estimates the crossing nose (frog) point & orientation between two diverging switch curves.
fn estimate_frog_nose(c0: &PolyLine, c1: &PolyLine, half_gauge: f64) -> Option<(Pt2D, f64, f64)> {
    let l0 = c0.length().inner_meters();
    let l1 = c1.length().inner_meters();
    if l0 < 1.5 || l1 < 1.5 {
        return None;
    }

    let (s0, e0) = (c0.first_pt(), c0.last_pt());
    let (s1, e1) = (c1.first_pt(), c1.last_pt());
    let same_dir =
        (e0.x() - s0.x()) * (e1.x() - s1.x()) + (e0.y() - s0.y()) * (e1.y() - s1.y()) >= 0.0;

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

/// Appends a sleek tapered manganese-steel V-nose frog polygon oriented along `(ux, uy)`.
fn append_tapered_frog(
    center: Pt2D,
    ux: f64,
    uy: f64,
    proj: &GpsProjector,
    out: &mut FlatPolygons,
) {
    let half_len = 0.68;
    let tip_hw = 0.055;
    let heel_hw = 0.17;
    let nx = -uy;
    let ny = ux;
    let cx = center.x();
    let cy = center.y();

    let c0 = proj.project_xy(cx - ux * half_len - nx * tip_hw, cy - uy * half_len - ny * tip_hw);
    let c1 = proj.project_xy(cx + ux * half_len - nx * heel_hw, cy + uy * half_len - ny * heel_hw);
    let c2 = proj.project_xy(cx + ux * half_len + nx * heel_hw, cy + uy * half_len + ny * heel_hw);
    let c3 = proj.project_xy(cx - ux * half_len + nx * tip_hw, cy - uy * half_len + ny * tip_hw);
    out.push_rect(c0, c1, c2, c3);
}

/// Estimates the switch-blade toe position, track direction, safe outer side (`-1.0` or `1.0`)
/// away from the diverging branch, and approach sign (`-1.0` or `1.0` along `(ux, uy)` toward the
/// switch toe) so trackside point machines and wayside signals never land between rails.
fn estimate_switch_point_machine(
    c0: &PolyLine,
    c1: &PolyLine,
) -> Option<(Pt2D, f64, f64, f64, f64)> {
    let l0 = c0.length().inner_meters();
    let l1 = c1.length().inner_meters();
    if l0 < 2.2 || l1 < 2.2 {
        return None;
    }
    let (s0, e0) = (c0.first_pt(), c0.last_pt());
    let (s1, e1) = (c1.first_pt(), c1.last_pt());
    let same_dir =
        (e0.x() - s0.x()) * (e1.x() - s1.x()) + (e0.y() - s0.y()) * (e1.y() - s1.y()) >= 0.0;

    let d_start = if same_dir {
        s0.dist_to(s1).inner_meters()
    } else {
        s0.dist_to(e1).inner_meters()
    };
    let d_end = if same_dir {
        e0.dist_to(e1).inner_meters()
    } else {
        e0.dist_to(s1).inner_meters()
    };

    let (toe_frac, toe_sign) = if d_start <= d_end {
        (0.18, -1.0)
    } else {
        (0.82, 1.0)
    };
    let (blade_pt, (ux, uy)) = sample_point_and_dir(c0, l0 * toe_frac)?;

    let mid0 = sample_point_and_dir(c0, l0 * 0.5)?.0;
    let mid1 = sample_point_and_dir(c1, l1 * 0.5)?.0;
    let nx = -uy;
    let ny = ux;
    let diverge_dot = (mid1.x() - mid0.x()) * nx + (mid1.y() - mid0.y()) * ny;
    let box_side = if diverge_dot >= 0.0 { -1.0 } else { 1.0 };

    Some((blade_pt, ux, uy, box_side, toe_sign))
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

/// Covers dead-end or footway-connected boarding platform intersections with a concrete platform
/// access ramp / end cap so `osm2streets` never leaves a dark asphalt stub at a platform tip.
pub(super) fn render_platform_intersection(
    streets: &StreetNetwork,
    intersection: &Intersection,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    if !opts.draw_platforms_and_stops || intersection.kind == IntersectionKind::MapEdge {
        return;
    }
    let mut primary_plat: Option<(&RailwayPlatformInfo, isize)> = None;
    for r in &intersection.roads {
        let road = &streets.roads[r];
        if road.railway.is_some() {
            return;
        }
        if road.lane_specs_ltr.iter().any(|l| {
            matches!(
                l.lt,
                LaneType::Driving | LaneType::Bus | LaneType::SharedLeftTurn | LaneType::Biking
            )
        }) {
            return;
        }
        if let Some(ref plat) = road.railway_platform {
            if opts.allows_kind(plat.kind) {
                primary_plat = Some((plat, road.layer));
            }
        }
    }
    let Some((plat, layer)) = primary_plat else {
        return;
    };

    let pts = intersection.polygon.get_outer_ring().points();
    if pts.len() < 4 {
        return;
    }
    let coords: Vec<[f64; 2]> = pts.iter().map(|p| proj.project_xy(p.x(), p.y())).collect();
    let Some(polys) = FlatPolygons::from_single_ring(coords) else {
        return;
    };
    let mut f = if opts.style != RailwayStyle::Realistic {
        let mut rf = RailFeature::new("rail map platform", polys);
        rf.style = Some(opts.style.as_str());
        rf
    } else {
        let plat_h = match plat.kind {
            RailwayKind::Rail | RailwayKind::Subway | RailwayKind::Preserved => 0.85,
            _ => 0.36,
        };
        let mut rf = RailFeature::new("rail platform ramp", polys);
        if opts.emit_3d_attributes {
            rf.base_height_m = Some(0.0);
            rf.height_m = Some(plat_h * 0.55);
            rf.material = Some("platform_concrete");
        }
        rf
    };
    f.railway_kind = plat.kind.as_str();
    f.intersection_id = Some(intersection.id.0);
    f.layer = Some(layer);
    f.lod = opts.lod.as_str();
    out.push(f);
}

/// Renders a railway / streetcar / light-rail boarding platform way across Map, Realistic, and 3D.
pub(super) fn render_railway_platform(
    road: &Road,
    plat: &RailwayPlatformInfo,
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    let center = maybe_simplify(&road.center_line, opts.simplify_tolerance_meters);
    let total_len = center.length().inner_meters();
    if total_len < 1.0 {
        return;
    }
    let Some(center_spine) = RibbonSpine::from_polyline(&center) else {
        return;
    };

    let first_idx = out.len();
    let plat_w = road.total_width().inner_meters().max(2.8);
    let plat_h = match plat.kind {
        RailwayKind::Rail | RailwayKind::Subway | RailwayKind::Preserved => 0.85,
        _ => 0.36,
    };

    if opts.style != RailwayStyle::Realistic {
        let map_w = plat_w.clamp(2.2, 3.2);
        if let Some(polys) = center_spine.centered_flat(map_w, proj) {
            let mut f = RailFeature::new("rail map platform", polys);
            f.style = Some(opts.style.as_str());
            out.push(f);
        }
    } else {
        if let Some(polys) = center_spine.centered_flat(plat_w, proj) {
            let mut f = RailFeature::new("rail platform", polys);
            if opts.emit_3d_attributes {
                f.base_height_m = Some(0.0);
                f.height_m = Some(plat_h);
                f.material = Some("platform_concrete");
            }
            out.push(f);
        }

        if opts.lod != RailwayLod::Low {
            let tactile_w = 0.26;
            let tactile_off = (plat_w * 0.5 - tactile_w * 0.5 - 0.06).max(0.3);
            let mut tactile_polys = FlatPolygons::new();
            for side in [-1.0, 1.0] {
                center_spine.append_offset_ring(side * tactile_off, tactile_w, proj, &mut tactile_polys);
            }
            let t_start = out.len();
            push_flat_polygons(
                out,
                tactile_polys,
                "rail platform tactile",
                opts.batch_multi_polygons,
            );
            if opts.emit_3d_attributes {
                for f in &mut out[t_start..] {
                    f.base_height_m = Some(plat_h);
                    f.height_m = Some(0.018);
                    f.material = Some("tactile_yellow");
                }
            }
        }

        if opts.lod == RailwayLod::CloseUp3D && total_len >= 8.0 {
            let d_start = total_len * 0.26;
            let d_end = total_len * 0.74;
            if let Some(canopy_pl) = extract_sub_polyline(&center, d_start, d_end) {
                let canopy_len = canopy_pl.length().inner_meters();
                let pillar_h = 2.55;
                let mut pillar_polys = FlatPolygons::new();
                let n_pillars = ((canopy_len / 7.5).round() as usize).clamp(2, 6);
                for idx in 0..n_pillars {
                    let frac = if n_pillars == 1 {
                        0.5
                    } else {
                        0.12 + 0.76 * (idx as f64 / (n_pillars - 1) as f64)
                    };
                    if let Some((pt, (ux, uy))) = sample_point_and_dir(&canopy_pl, canopy_len * frac)
                    {
                        append_oriented_rect(pt, ux, uy, 0.20, 0.20, proj, &mut pillar_polys);
                    }
                }
                let p_start = out.len();
                push_flat_polygons(
                    out,
                    pillar_polys,
                    "rail platform pillar",
                    opts.batch_multi_polygons,
                );
                if opts.emit_3d_attributes {
                    for f in &mut out[p_start..] {
                        f.base_height_m = Some(plat_h);
                        f.height_m = Some(pillar_h);
                        f.material = Some("galvanized_steel");
                    }
                }

                // Waiting benches + central tinted glass windscreen divider placed cleanly in the
                // bays between shelter pillars so island platforms serve both boarding sides.
                if n_pillars >= 2 {
                    let mut bench_polys = FlatPolygons::new();
                    let mut windscreen_polys = FlatPolygons::new();
                    for idx in 0..(n_pillars - 1) {
                        let f0 = 0.12 + 0.76 * (idx as f64 / (n_pillars - 1) as f64);
                        let f1 = 0.12 + 0.76 * ((idx + 1) as f64 / (n_pillars - 1) as f64);
                        let mid_frac = (f0 + f1) * 0.5;
                        if let Some((pt, (ux, uy))) =
                            sample_point_and_dir(&canopy_pl, canopy_len * mid_frac)
                        {
                            append_oriented_rect(pt, ux, uy, 0.52, 1.85, proj, &mut bench_polys);
                            append_oriented_rect(
                                pt,
                                ux,
                                uy,
                                0.07,
                                1.85,
                                proj,
                                &mut windscreen_polys,
                            );
                        }
                    }
                    let b_start = out.len();
                    push_flat_polygons(
                        out,
                        bench_polys,
                        "rail platform bench",
                        opts.batch_multi_polygons,
                    );
                    if opts.emit_3d_attributes {
                        for f in &mut out[b_start..] {
                            f.base_height_m = Some(plat_h);
                            f.height_m = Some(0.46);
                            f.material = Some("wood");
                        }
                    }

                    let w_start = out.len();
                    push_flat_polygons(
                        out,
                        windscreen_polys,
                        "rail platform windscreen",
                        opts.batch_multi_polygons,
                    );
                    if opts.emit_3d_attributes {
                        for f in &mut out[w_start..] {
                            f.base_height_m = Some(plat_h + 0.46);
                            f.height_m = Some(1.62);
                            f.material = Some("tinted_glass");
                        }
                    }
                }

                // Suspended under-canopy station signage panel facing both tracks.
                if let Some((pt, (ux, uy))) = sample_point_and_dir(&canopy_pl, canopy_len * 0.5) {
                    let mut sign_polys = FlatPolygons::new();
                    append_oriented_rect(pt, ux, uy, 0.14, 2.20, proj, &mut sign_polys);
                    let s_start = out.len();
                    push_flat_polygons(
                        out,
                        sign_polys,
                        "rail platform sign",
                        opts.batch_multi_polygons,
                    );
                    if opts.emit_3d_attributes {
                        for f in &mut out[s_start..] {
                            f.base_height_m = Some(plat_h + 2.15);
                            f.height_m = Some(0.36);
                            f.material = Some("transit_sign");
                        }
                    }
                }

                let canopy_w = (plat_w - 0.35).max(1.8);
                if let Some(polys) = polyline_ribbon_flat(&canopy_pl, canopy_w, proj) {
                    let mut f = RailFeature::new("rail platform canopy", polys);
                    if opts.emit_3d_attributes {
                        f.base_height_m = Some(plat_h + pillar_h);
                        f.height_m = Some(0.14);
                        f.material = Some("shelter_canopy");
                    }
                    out.push(f);
                }
            }

            // Ticket vending / fare validator kiosks placed near both open landing ends of longer
            // platforms (outside the shelter canopy span) with illuminated approach-facing screens.
            if total_len >= 18.0 && plat_w >= 2.4 {
                let mut kiosk_polys = FlatPolygons::new();
                let mut screen_polys = FlatPolygons::new();
                for &(frac, face_sign) in &[(0.14, -1.0_f64), (0.86, 1.0_f64)] {
                    if let Some((pt, (ux, uy))) = sample_point_and_dir(&center, total_len * frac) {
                        append_oriented_rect(pt, ux, uy, 0.56, 0.62, proj, &mut kiosk_polys);
                        let screen_pt = Pt2D::new(
                            pt.x() + ux * (face_sign * 0.31),
                            pt.y() + uy * (face_sign * 0.31),
                        );
                        append_oriented_rect(
                            screen_pt,
                            ux,
                            uy,
                            0.40,
                            0.06,
                            proj,
                            &mut screen_polys,
                        );
                    }
                }
                let k_start = out.len();
                push_flat_polygons(
                    out,
                    kiosk_polys,
                    "rail platform kiosk",
                    opts.batch_multi_polygons,
                );
                if opts.emit_3d_attributes {
                    for f in &mut out[k_start..] {
                        f.base_height_m = Some(plat_h);
                        f.height_m = Some(1.56);
                        f.material = Some("transit_kiosk");
                    }
                }
                let sc_start = out.len();
                push_flat_polygons(
                    out,
                    screen_polys,
                    "rail platform screen",
                    opts.batch_multi_polygons,
                );
                if opts.emit_3d_attributes {
                    for f in &mut out[sc_start..] {
                        f.base_height_m = Some(plat_h + 0.94);
                        f.height_m = Some(0.44);
                        f.material = Some("screen_glow");
                    }
                }
            }
        }
    }

    let lod_str = opts.lod.as_str();
    let kind_str = plat.kind.as_str();
    for f in &mut out[first_idx..] {
        f.railway_kind = kind_str;
        f.road_id = Some(road.id.0);
        f.layer = Some(road.layer);
        f.lod = lod_str;
        f.tactile_paving = plat.tactile_paving;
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

fn circle_flat(pt: Pt2D, radius: f64, proj: &GpsProjector) -> FlatPolygons {
    let mut coords = Vec::with_capacity(17);
    for &(cx, cy) in &UNIT_CIRCLE_16 {
        coords.push(proj.project_xy(pt.x() + cx * radius, pt.y() + cy * radius));
    }
    if let Some(&first) = coords.first() {
        coords.push(first);
    }
    FlatPolygons::from_single_ring(coords).unwrap_or_default()
}

/// Renders OSM streetcar stops, light-rail stations, and railway halts across Map & Realistic styles.
pub(super) fn render_railway_stops(
    stops: &[RailwayStop],
    proj: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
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

            let mut halo = RailFeature::new("transit stop halo", circle_flat(stop.pt, outer_r, proj));
            halo.style = Some(style_str);
            out.push(halo);

            let mut dot = RailFeature::new("transit stop dot", circle_flat(stop.pt, inner_r, proj));
            dot.style = Some(style_str);
            out.push(dot);
        } else if matches!(opts.lod, RailwayLod::High | RailwayLod::CloseUp3D) {
            let r = if stop.is_station { 0.85 } else { 0.55 };
            let mut f = RailFeature::new("rail stop marker", circle_flat(stop.pt, r, proj));
            if opts.emit_3d_attributes {
                f.base_height_m = Some(0.02);
                f.height_m = Some(0.02);
                f.material = Some("transit_sign");
            }
            out.push(f);
        }

        for f in &mut out[first_idx..] {
            f.railway_kind = kind_str;
            f.lod = lod_str;
            f.is_station = Some(stop.is_station);
            f.name = stop.name.clone();
            f.ref_code = stop.ref_code.clone();
        }
    }
}
