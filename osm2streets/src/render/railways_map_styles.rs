use geojson::Feature;
use geom::{PolyLine, Pt2D};

use super::railways::{
    append_sleeper_rings, build_connector_polyline, compute_track_centers, map_edge_stub_length,
    match_arm_tracks, maybe_simplify, pair_railway_arms, polyline_ribbon_ring, push_polygons,
    stamp_intersection_props, CartographicPattern, GpsProjector, RailArm, RailwayLod,
    RailwayRenderOptions, RailwayStyle, RibbonSpine,
};
use crate::railway::{RailwayInfo, RailwayKind};
use crate::{Intersection, IntersectionKind, LaneType, Road, StreetNetwork};

/// Renders a railway road in `Cartographic` or `TransitMap` map style.
pub(super) fn render_map_style_road(
    road: &Road,
    info: &RailwayInfo,
    gps: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<Feature>,
) {
    let center = maybe_simplify(&road.center_line, opts.simplify_tolerance_meters);
    if center.length().inner_meters() < 0.05 {
        return;
    }

    let first_idx = out.len();
    let track_centers = compute_track_centers(&center, info);

    let mut casings = Vec::new();
    let mut lines = Vec::new();
    let mut dashes = Vec::new();
    let mut ticks = Vec::new();
    let mut tram_casings = Vec::new();
    let mut tram_lines = Vec::new();
    let mut tunnels = Vec::new();
    let mut transit_halos = Vec::new();
    let mut transit_lines = Vec::new();
    let mut transit_highlights = Vec::new();

    for track in &track_centers {
        emit_map_track_geometry(
            track,
            info.kind,
            info.is_tunnel,
            gps,
            opts,
            &mut MapGeometryBuckets {
                casings: &mut casings,
                lines: &mut lines,
                dashes: &mut dashes,
                ticks: &mut ticks,
                tram_casings: &mut tram_casings,
                tram_lines: &mut tram_lines,
                tunnels: &mut tunnels,
                transit_halos: &mut transit_halos,
                transit_lines: &mut transit_lines,
                transit_highlights: &mut transit_highlights,
            },
        );
    }

    flush_map_buckets(
        out,
        opts.batch_multi_polygons,
        casings,
        lines,
        dashes,
        ticks,
        tram_casings,
        tram_lines,
        tunnels,
        transit_halos,
        transit_lines,
        transit_highlights,
    );

    let lod_str = opts.lod.as_str();
    let kind_str = info.kind.as_str();
    let style_str = opts.style.as_str();
    for f in &mut out[first_idx..] {
        f.set_property("style", style_str);
        f.set_property("railway_kind", kind_str);
        f.set_property("road", road.id.0);
        f.set_property("layer", road.layer);
        f.set_property("lod", lod_str);
        f.set_property("gauge", info.gauge_meters);
        if info.embedded {
            f.set_property("embedded", true);
        }
        if info.is_tunnel {
            f.set_property("tunnel", true);
        }
    }
}

/// Renders embedded streetcar/rail tracks on a regular highway in `Cartographic` or `TransitMap` style.
pub(super) fn render_map_style_embedded_highway(
    road: &Road,
    kind: RailwayKind,
    gps: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<Feature>,
) {
    if !opts.draw_rails {
        return;
    }
    let lane_centers = road.get_lane_center_lines();
    let driving_indices: Vec<usize> = road
        .lane_specs_ltr
        .iter()
        .enumerate()
        .filter(|(_, l)| matches!(l.lt, LaneType::Driving | LaneType::Bus))
        .map(|(idx, _)| idx)
        .collect();
    if driving_indices.is_empty() {
        return;
    }

    let chosen_lanes: Vec<&PolyLine> = if let Some(pair) = driving_indices
        .windows(2)
        .find(|w| road.lane_specs_ltr[w[0]].dir != road.lane_specs_ltr[w[1]].dir)
    {
        vec![&lane_centers[pair[0]], &lane_centers[pair[1]]]
    } else {
        vec![&lane_centers[driving_indices[driving_indices.len() / 2]]]
    };

    let first_idx = out.len();
    let mut casings = Vec::new();
    let mut lines = Vec::new();
    let mut dashes = Vec::new();
    let mut ticks = Vec::new();
    let mut tram_casings = Vec::new();
    let mut tram_lines = Vec::new();
    let mut tunnels = Vec::new();
    let mut transit_halos = Vec::new();
    let mut transit_lines = Vec::new();
    let mut transit_highlights = Vec::new();

    for lane_pl in chosen_lanes {
        let track = maybe_simplify(lane_pl, opts.simplify_tolerance_meters);
        emit_map_track_geometry(
            &track,
            kind,
            false,
            gps,
            opts,
            &mut MapGeometryBuckets {
                casings: &mut casings,
                lines: &mut lines,
                dashes: &mut dashes,
                ticks: &mut ticks,
                tram_casings: &mut tram_casings,
                tram_lines: &mut tram_lines,
                tunnels: &mut tunnels,
                transit_halos: &mut transit_halos,
                transit_lines: &mut transit_lines,
                transit_highlights: &mut transit_highlights,
            },
        );
    }

    flush_map_buckets(
        out,
        opts.batch_multi_polygons,
        casings,
        lines,
        dashes,
        ticks,
        tram_casings,
        tram_lines,
        tunnels,
        transit_halos,
        transit_lines,
        transit_highlights,
    );

    let lod_str = opts.lod.as_str();
    let kind_str = kind.as_str();
    let style_str = opts.style.as_str();
    let gauge = kind.default_gauge_meters();
    for f in &mut out[first_idx..] {
        f.set_property("style", style_str);
        f.set_property("railway_kind", kind_str);
        f.set_property("road", road.id.0);
        f.set_property("layer", road.layer);
        f.set_property("lod", lod_str);
        f.set_property("gauge", gauge);
        f.set_property("embedded", true);
    }
}

/// Renders continuous curved map-style railway connectors across intersections and switches.
pub(super) fn render_map_style_intersection(
    streets: &StreetNetwork,
    intersection: &Intersection,
    gps: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<Feature>,
) {
    let has_rail = intersection
        .roads
        .iter()
        .any(|r| streets.roads[r].railway.is_some());
    if !has_rail {
        if opts.draw_platforms_and_stops
            && intersection
                .roads
                .iter()
                .any(|r| streets.roads[r].railway_platform.is_some())
        {
            super::railways_3d::render_platform_intersection(
                streets,
                intersection,
                gps,
                opts,
                out,
            );
        }
        return;
    }
    if !opts.draw_intersection_tracks {
        return;
    }

    let mut arms: Vec<RailArm<'_>> = Vec::with_capacity(intersection.roads.len());
    for r in &intersection.roads {
        let road = &streets.roads[r];
        if let Some(ref info) = road.railway {
            if !opts.allows_kind(info.kind) || (info.is_tunnel && !opts.include_tunnels) {
                continue;
            }
            if let Some(arm) = RailArm::from_road(road, info, intersection.id) {
                arms.push(arm);
            }
        }
    }

    if arms.len() == 1 && intersection.kind == IntersectionKind::MapEdge {
        let arm = &arms[0];
        let info = arm.info;
        let first_idx = out.len();
        let mut casings = Vec::new();
        let mut lines = Vec::new();
        let mut dashes = Vec::new();
        let mut ticks = Vec::new();
        let mut tram_casings = Vec::new();
        let mut tram_lines = Vec::new();
        let mut tunnels = Vec::new();
        let mut transit_halos = Vec::new();
        let mut transit_lines = Vec::new();
        let mut transit_highlights = Vec::new();

        for &(pt, (ux, uy)) in &arm.tracks {
            let stub_len = map_edge_stub_length(intersection, pt, ux, uy);
            if stub_len < 0.08 {
                continue;
            }
            let end_pt = Pt2D::new(pt.x() + ux * stub_len, pt.y() + uy * stub_len);
            if let Ok(stub) = PolyLine::new(vec![pt, end_pt]) {
                emit_map_track_geometry(
                    &stub,
                    info.kind,
                    info.is_tunnel,
                    gps,
                    opts,
                    &mut MapGeometryBuckets {
                        casings: &mut casings,
                        lines: &mut lines,
                        dashes: &mut dashes,
                        ticks: &mut ticks,
                        tram_casings: &mut tram_casings,
                        tram_lines: &mut tram_lines,
                        tunnels: &mut tunnels,
                        transit_halos: &mut transit_halos,
                        transit_lines: &mut transit_lines,
                        transit_highlights: &mut transit_highlights,
                    },
                );
            }
        }
        flush_map_buckets(
            out,
            opts.batch_multi_polygons,
            casings,
            lines,
            dashes,
            ticks,
            tram_casings,
            tram_lines,
            tunnels,
            transit_halos,
            transit_lines,
            transit_highlights,
        );
        let style_str = opts.style.as_str();
        stamp_intersection_props(
            &mut out[first_idx..],
            intersection.id.0,
            info,
            arm.layer,
            opts.lod,
        );
        for f in &mut out[first_idx..] {
            f.set_property("style", style_str);
        }
        return;
    }

    if arms.len() < 2 {
        return;
    }

    let pairs = pair_railway_arms(&arms);
    if pairs.is_empty() {
        return;
    }

    let first_idx = out.len();
    let primary_info = arms[0].info;
    let primary_layer = arms.iter().map(|a| a.layer).max().unwrap_or(0);

    let mut casings = Vec::new();
    let mut lines = Vec::new();
    let mut dashes = Vec::new();
    let mut ticks = Vec::new();
    let mut tram_casings = Vec::new();
    let mut tram_lines = Vec::new();
    let mut tunnels = Vec::new();
    let mut transit_halos = Vec::new();
    let mut transit_lines = Vec::new();
    let mut transit_highlights = Vec::new();

    for (ia, ib) in pairs {
        let a = &arms[ia];
        let b = &arms[ib];
        let info = a.info;
        for ((pa, da), (pb, db)) in match_arm_tracks(a, b) {
            let d = pa.dist_to(pb).inner_meters();
            if d < 0.05 || d > 80.0 {
                continue;
            }
            let out_dir = (-db.0, -db.1);
            let Some(curve) = build_connector_polyline(pa, da, pb, out_dir, opts.lod) else {
                continue;
            };
            emit_map_track_geometry(
                &curve,
                info.kind,
                info.is_tunnel,
                gps,
                opts,
                &mut MapGeometryBuckets {
                    casings: &mut casings,
                    lines: &mut lines,
                    dashes: &mut dashes,
                    ticks: &mut ticks,
                    tram_casings: &mut tram_casings,
                    tram_lines: &mut tram_lines,
                    tunnels: &mut tunnels,
                    transit_halos: &mut transit_halos,
                    transit_lines: &mut transit_lines,
                    transit_highlights: &mut transit_highlights,
                },
            );
        }
    }

    flush_map_buckets(
        out,
        opts.batch_multi_polygons,
        casings,
        lines,
        dashes,
        ticks,
        tram_casings,
        tram_lines,
        tunnels,
        transit_halos,
        transit_lines,
        transit_highlights,
    );

    let style_str = opts.style.as_str();
    stamp_intersection_props(
        &mut out[first_idx..],
        intersection.id.0,
        primary_info,
        primary_layer,
        opts.lod,
    );
    for f in &mut out[first_idx..] {
        f.set_property("style", style_str);
    }
}

struct MapGeometryBuckets<'a> {
    casings: &'a mut Vec<Vec<Vec<Vec<f64>>>>,
    lines: &'a mut Vec<Vec<Vec<Vec<f64>>>>,
    dashes: &'a mut Vec<Vec<Vec<Vec<f64>>>>,
    ticks: &'a mut Vec<Vec<Vec<Vec<f64>>>>,
    tram_casings: &'a mut Vec<Vec<Vec<Vec<f64>>>>,
    tram_lines: &'a mut Vec<Vec<Vec<Vec<f64>>>>,
    tunnels: &'a mut Vec<Vec<Vec<Vec<f64>>>>,
    transit_halos: &'a mut Vec<Vec<Vec<Vec<f64>>>>,
    transit_lines: &'a mut Vec<Vec<Vec<Vec<f64>>>>,
    transit_highlights: &'a mut Vec<Vec<Vec<Vec<f64>>>>,
}

fn emit_map_track_geometry(
    track: &PolyLine,
    kind: RailwayKind,
    is_tunnel: bool,
    gps: &GpsProjector,
    opts: &RailwayRenderOptions,
    b: &mut MapGeometryBuckets<'_>,
) {
    if !opts.draw_rails {
        return;
    }
    match opts.style {
        RailwayStyle::Cartographic => {
            emit_cartographic_track(track, kind, is_tunnel, gps, opts, b);
        }
        RailwayStyle::TransitMap => {
            emit_transit_map_track(track, kind, is_tunnel, gps, opts, b);
        }
        RailwayStyle::Realistic => {}
    }
}

fn emit_cartographic_track(
    track: &PolyLine,
    kind: RailwayKind,
    is_tunnel: bool,
    gps: &GpsProjector,
    opts: &RailwayRenderOptions,
    b: &mut MapGeometryBuckets<'_>,
) {
    if is_tunnel {
        // Dashed subtle corridor for underground tunnels.
        let (w, dash, gap) = match opts.lod {
            RailwayLod::Low => (0.90, 4.5, 4.5),
            RailwayLod::Medium => (0.75, 3.0, 3.0),
            RailwayLod::High | RailwayLod::CloseUp3D => (0.65, 2.2, 2.2),
        };
        append_dash_rings(track, dash, gap, w, gps, b.tunnels);
        return;
    }

    // Streetcars get a refined, non-cluttering cartographic treatment over streets.
    if kind == RailwayKind::Tram {
        match opts.cartographic_pattern {
            CartographicPattern::AlternatingDash => {
                let Some(spine) = RibbonSpine::from_polyline(track) else {
                    return;
                };
                match opts.lod {
                    RailwayLod::Low => {
                        if let Some(ring) = spine.centered_ring(0.78, gps) {
                            b.tram_casings.push(vec![ring]);
                        }
                        if let Some(ring) = spine.centered_ring(0.42, gps) {
                            b.tram_lines.push(vec![ring]);
                        }
                    }
                    RailwayLod::Medium => {
                        if let Some(ring) = spine.centered_ring(0.70, gps) {
                            b.tram_casings.push(vec![ring]);
                        }
                        if let Some(ring) = spine.centered_ring(0.34, gps) {
                            b.tram_lines.push(vec![ring]);
                        }
                    }
                    RailwayLod::High | RailwayLod::CloseUp3D => {
                        // Sleek dual cartographic streetcar lines inside a delicate casing halo.
                        if let Some(ring) = spine.centered_ring(1.35, gps) {
                            b.tram_casings.push(vec![ring]);
                        }
                        for side in [-1.0, 1.0] {
                            if let Some(ring) = spine.offset_ring(side * 0.42, 0.22, gps) {
                                b.tram_lines.push(vec![ring]);
                            }
                        }
                    }
                }
            }
            CartographicPattern::CrossTicks => {
                let (spine_w, tick_spacing, tick_len, tick_w) = match opts.lod {
                    RailwayLod::Low => (0.42, 6.0, 1.25, 0.26),
                    RailwayLod::Medium => (0.34, 4.5, 1.20, 0.22),
                    RailwayLod::High | RailwayLod::CloseUp3D => (0.28, 3.2, 1.15, 0.20),
                };
                if let Some(ring) = polyline_ribbon_ring(track, spine_w, gps) {
                    b.tram_lines.push(vec![ring]);
                }
                append_sleeper_rings(track, tick_spacing, tick_len, tick_w, gps, b.ticks);
            }
        }
        return;
    }

    // Heavy rail, light rail, subway, narrow gauge, monorail, funicular.
    let kind_scale = match kind {
        RailwayKind::Rail | RailwayKind::Preserved => 1.0,
        RailwayKind::Subway => 0.95,
        RailwayKind::LightRail => 0.85,
        RailwayKind::NarrowGauge | RailwayKind::Funicular | RailwayKind::Monorail => 0.78,
        RailwayKind::Miniature => 0.55,
        RailwayKind::Tram => 0.65,
    };

    match opts.cartographic_pattern {
        CartographicPattern::AlternatingDash => {
            let (base_casing, dash_len, gap_len) = match opts.lod {
                RailwayLod::Low => (1.45, 5.5, 5.5),
                RailwayLod::Medium => (1.20, 3.8, 3.8),
                RailwayLod::High | RailwayLod::CloseUp3D => (1.05, 2.6, 2.6),
            };
            let casing_w = base_casing * kind_scale;
            let dash_w = casing_w * 0.56;
            if let Some(ring) = polyline_ribbon_ring(track, casing_w, gps) {
                b.casings.push(vec![ring]);
            }
            let (d, g) = if matches!(kind, RailwayKind::Monorail | RailwayKind::Funicular) {
                (dash_len * 0.55, gap_len * 0.55)
            } else {
                (dash_len, gap_len)
            };
            append_dash_rings(track, d, g, dash_w, gps, b.dashes);
        }
        CartographicPattern::CrossTicks => {
            let (spine_w, spacing, tick_len, tick_w) = match opts.lod {
                RailwayLod::Low => (0.55 * kind_scale, 6.5, 2.2 * kind_scale, 0.38 * kind_scale),
                RailwayLod::Medium => {
                    (0.46 * kind_scale, 4.4, 2.0 * kind_scale, 0.32 * kind_scale)
                }
                RailwayLod::High | RailwayLod::CloseUp3D => {
                    (0.38 * kind_scale, 3.0, 1.85 * kind_scale, 0.26 * kind_scale)
                }
            };
            if let Some(ring) = polyline_ribbon_ring(track, spine_w, gps) {
                b.lines.push(vec![ring]);
            }
            append_sleeper_rings(track, spacing, tick_len, tick_w, gps, b.ticks);
        }
    }
}

fn emit_transit_map_track(
    track: &PolyLine,
    kind: RailwayKind,
    is_tunnel: bool,
    gps: &GpsProjector,
    opts: &RailwayRenderOptions,
    b: &mut MapGeometryBuckets<'_>,
) {
    let kind_scale = match kind {
        RailwayKind::Rail | RailwayKind::Preserved => 1.0,
        RailwayKind::Subway => 0.95,
        RailwayKind::LightRail => 0.88,
        RailwayKind::Tram => 0.70,
        RailwayKind::NarrowGauge | RailwayKind::Monorail | RailwayKind::Funicular => 0.78,
        RailwayKind::Miniature => 0.50,
    };

    let (halo_w, line_w) = match opts.lod {
        RailwayLod::Low => (1.55 * kind_scale, 0.92 * kind_scale),
        RailwayLod::Medium => (1.30 * kind_scale, 0.76 * kind_scale),
        RailwayLod::High | RailwayLod::CloseUp3D => (1.15 * kind_scale, 0.66 * kind_scale),
    };

    if is_tunnel {
        append_dash_rings(track, 3.5, 3.5, line_w, gps, b.tunnels);
        return;
    }

    let Some(spine) = RibbonSpine::from_polyline(track) else {
        return;
    };
    if let Some(ring) = spine.centered_ring(halo_w, gps) {
        b.transit_halos.push(vec![ring]);
    }
    if let Some(ring) = spine.centered_ring(line_w, gps) {
        b.transit_lines.push(vec![ring]);
    }
    // At High/CloseUp3D LOD, add a delicate crisp inner stripe so zoomed-in map views stay refined.
    if matches!(opts.lod, RailwayLod::High | RailwayLod::CloseUp3D) {
        let hi_w = (line_w * 0.28).max(0.12);
        if kind == RailwayKind::Rail || kind == RailwayKind::Preserved {
            append_dash_rings(track, 2.8, 2.8, hi_w, gps, b.transit_highlights);
        } else if let Some(ring) = spine.centered_ring(hi_w, gps) {
            b.transit_highlights.push(vec![ring]);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn flush_map_buckets(
    out: &mut Vec<Feature>,
    batch: bool,
    casings: Vec<Vec<Vec<Vec<f64>>>>,
    lines: Vec<Vec<Vec<Vec<f64>>>>,
    dashes: Vec<Vec<Vec<Vec<f64>>>>,
    ticks: Vec<Vec<Vec<Vec<f64>>>>,
    tram_casings: Vec<Vec<Vec<Vec<f64>>>>,
    tram_lines: Vec<Vec<Vec<Vec<f64>>>>,
    tunnels: Vec<Vec<Vec<Vec<f64>>>>,
    transit_halos: Vec<Vec<Vec<Vec<f64>>>>,
    transit_lines: Vec<Vec<Vec<Vec<f64>>>>,
    transit_highlights: Vec<Vec<Vec<Vec<f64>>>>,
) {
    push_polygons(out, casings, "rail map casing", batch);
    push_polygons(out, tram_casings, "tram map casing", batch);
    push_polygons(out, transit_halos, "transit map halo", batch);
    push_polygons(out, lines, "rail map line", batch);
    push_polygons(out, tram_lines, "tram map line", batch);
    push_polygons(out, transit_lines, "transit map line", batch);
    push_polygons(out, dashes, "rail map dash", batch);
    push_polygons(out, ticks, "rail map tick", batch);
    push_polygons(out, transit_highlights, "transit map highlight", batch);
    push_polygons(out, tunnels, "rail map tunnel", batch);
}

/// Single-pass O(V + D) curve-following dash polygon generator in GPS coordinates (zero earcut).
pub(super) fn append_dash_rings(
    track: &PolyLine,
    dash_len: f64,
    gap_len: f64,
    width: f64,
    gps: &GpsProjector,
    out_polys: &mut Vec<Vec<Vec<Vec<f64>>>>,
) {
    let pts = track.points();
    if pts.len() < 2 || dash_len <= 0.0 || width <= 0.0 {
        return;
    }
    let total_len = track.length().inner_meters();
    if total_len < 0.05 {
        return;
    }

    let est = (total_len / (dash_len + gap_len).max(0.1)).ceil() as usize + 1;
    out_polys.reserve(est);

    let mut in_dash = true;
    let mut remaining = dash_len;
    let mut cur_pts: Vec<Pt2D> = vec![pts[0]];

    for pair in pts.windows(2) {
        let (p0, p1) = (pair[0], pair[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let seg_len = dx.hypot(dy);
        if seg_len < 1e-6 {
            continue;
        }
        let mut pos = 0.0;
        while pos < seg_len - 1e-6 {
            let step = remaining.min(seg_len - pos);
            let next_pos = pos + step;
            let frac = next_pos / seg_len;
            let next_pt = Pt2D::new(p0.x() + dx * frac, p0.y() + dy * frac);

            if in_dash {
                cur_pts.push(next_pt);
            }
            remaining -= step;
            pos = next_pos;

            if remaining <= 1e-5 {
                if in_dash {
                    if let Some(ring) = fast_strip_ring(&cur_pts, width, gps) {
                        out_polys.push(vec![ring]);
                    }
                    cur_pts.clear();
                }
                in_dash = !in_dash;
                remaining = if in_dash { dash_len } else { gap_len };
                if in_dash {
                    cur_pts.push(next_pt);
                }
            }
        }
    }

    if in_dash && cur_pts.len() >= 2 {
        if let Some(ring) = fast_strip_ring(&cur_pts, width, gps) {
            out_polys.push(vec![ring]);
        }
    }
}

/// Builds a fast mitered/beveled ribbon ring directly from a short list of points (zero earcut).
pub(super) fn fast_strip_ring(pts: &[Pt2D], width: f64, gps: &GpsProjector) -> Option<Vec<Vec<f64>>> {
    if pts.len() < 2 {
        return None;
    }
    let hw = width / 2.0;

    // Fast O(1) path for straight 2-point segments (majority of dashes).
    if pts.len() == 2 {
        let (p0, p1) = (pts[0], pts[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let len = dx.hypot(dy);
        if len < 1e-4 {
            return None;
        }
        let nx = (-dy / len) * hw;
        let ny = (dx / len) * hw;
        let c0 = gps.project_xy(p0.x() - nx, p0.y() - ny);
        let c1 = gps.project_xy(p1.x() - nx, p1.y() - ny);
        let c2 = gps.project_xy(p1.x() + nx, p1.y() + ny);
        let c3 = gps.project_xy(p0.x() + nx, p0.y() + ny);
        return Some(vec![
            vec![c0[0], c0[1]],
            vec![c1[0], c1[1]],
            vec![c2[0], c2[1]],
            vec![c3[0], c3[1]],
            vec![c0[0], c0[1]],
        ]);
    }

    // Deduplicate near-identical points before computing vertex normals.
    let mut clean: Vec<Pt2D> = Vec::with_capacity(pts.len());
    for &p in pts {
        if clean.last().is_none_or(|prev| {
            (p.x() - prev.x()).hypot(p.y() - prev.y()) > 1e-3
        }) {
            clean.push(p);
        }
    }
    if clean.len() < 2 {
        return None;
    }

    // Compute per-segment unit normals.
    let n_segs = clean.len() - 1;
    let mut normals: Vec<(f64, f64)> = Vec::with_capacity(n_segs);
    for w in clean.windows(2) {
        let dx = w[1].x() - w[0].x();
        let dy = w[1].y() - w[0].y();
        let len = dx.hypot(dy);
        normals.push((-dy / len, dx / len));
    }

    let mut left: Vec<Vec<f64>> = Vec::with_capacity(clean.len());
    let mut right: Vec<Vec<f64>> = Vec::with_capacity(clean.len());

    for idx in 0..clean.len() {
        let (nx, ny) = if idx == 0 {
            normals[0]
        } else if idx == clean.len() - 1 {
            normals[n_segs - 1]
        } else {
            let (n0x, n0y) = normals[idx - 1];
            let (n1x, n1y) = normals[idx];
            let bx = n0x + n1x;
            let by = n0y + n1y;
            let blen = bx.hypot(by);
            if blen < 1e-4 {
                (n0x, n0y)
            } else {
                // Clamp miter extension to 2x half-width to avoid spikes on acute bends.
                let (ux, uy) = (bx / blen, by / blen);
                let dot = (ux * n0x + uy * n0y).max(0.5);
                (ux / dot, uy / dot)
            }
        };
        let p = clean[idx];
        left.push(gps.project_vec(p.x() + nx * hw, p.y() + ny * hw));
        right.push(gps.project_vec(p.x() - nx * hw, p.y() - ny * hw));
    }

    let mut ring = Vec::with_capacity(left.len() + right.len() + 1);
    ring.extend(left);
    ring.extend(right.into_iter().rev());
    if let Some(first) = ring.first().cloned() {
        ring.push(first);
    }
    Some(ring)
}
