use geom::{PolyLine, Pt2D};

use super::railways::{
    append_oriented_rect, build_connector_polyline, compute_track_centers, detect_parallel_sides,
    extend_center_for_map_edges, match_arm_tracks, maybe_simplify, pair_railway_arms,
    stamp_intersection_props, track_bed_width, CartographicPattern, ExplicitRailEntry,
    GpsProjector, ParallelSides, RailArm, RailwayLod, RailwayRenderOptions, RailwayStyle,
    RibbonSpine,
};
use super::railways_geojson::{push_flat_polygons, FlatPolygons, RailFeature};
use crate::railway::{RailwayInfo, RailwayKind};
use crate::{Intersection, IntersectionKind, LaneType, Road, StreetNetwork};

/// Renders a railway road in `Cartographic` or `TransitMap` map style.
#[allow(clippy::too_many_arguments)]
pub(super) fn render_map_style_road(
    streets: &StreetNetwork,
    road: &Road,
    info: &RailwayInfo,
    explicit_rails: &[ExplicitRailEntry<'_>],
    gps: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    let simplified = maybe_simplify(&road.center_line, opts.simplify_tolerance_meters);
    let center = if opts.draw_intersection_tracks {
        extend_center_for_map_edges(streets, road, simplified)
    } else {
        simplified
    };
    if center.length().inner_meters() < 0.05 {
        return;
    }

    let first_idx = out.len();
    let track_centers = compute_track_centers(&center, info);

    let mut bridge_decks = FlatPolygons::new();
    let mut bridge_casings = FlatPolygons::new();
    let mut casings = FlatPolygons::new();
    let mut lines = FlatPolygons::new();
    let mut dashes = FlatPolygons::new();
    let mut ticks = FlatPolygons::new();
    let mut tram_casings = FlatPolygons::new();
    let mut tram_lines = FlatPolygons::new();
    let mut tunnels = FlatPolygons::new();
    let mut transit_halos = FlatPolygons::new();
    let mut transit_lines = FlatPolygons::new();
    let mut transit_highlights = FlatPolygons::new();

    if opts.draw_rails && info.is_bridge && !info.embedded && !info.is_tunnel {
        let half_bed = track_bed_width(info, road, track_centers.len()) * 0.5;
        let bridge_sides = if opts.unify_parallel_corridors {
            detect_parallel_sides(&center, &[road.id], road.layer, half_bed, true, explicit_rails)
        } else {
            ParallelSides::default()
        };
        append_map_bridge_casings(
            streets,
            road,
            &center,
            info,
            track_centers.len(),
            bridge_sides,
            gps,
            opts,
            &mut bridge_decks,
            &mut bridge_casings,
        );
    }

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
        bridge_decks,
        bridge_casings,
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
        f.style = Some(style_str);
        f.railway_kind = kind_str;
        f.road_id = Some(road.id.0);
        f.layer = Some(road.layer);
        f.lod = lod_str;
        f.gauge = Some(info.gauge_meters);
        f.embedded = info.embedded;
        f.tunnel = info.is_tunnel;
    }
}

/// Renders embedded streetcar/rail tracks on a regular highway in `Cartographic` or `TransitMap` style.
pub(super) fn render_map_style_embedded_highway(
    road: &Road,
    kind: RailwayKind,
    gps: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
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
    let mut casings = FlatPolygons::new();
    let mut lines = FlatPolygons::new();
    let mut dashes = FlatPolygons::new();
    let mut ticks = FlatPolygons::new();
    let mut tram_casings = FlatPolygons::new();
    let mut tram_lines = FlatPolygons::new();
    let mut tunnels = FlatPolygons::new();
    let mut transit_halos = FlatPolygons::new();
    let mut transit_lines = FlatPolygons::new();
    let mut transit_highlights = FlatPolygons::new();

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
        FlatPolygons::new(),
        FlatPolygons::new(),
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
        f.style = Some(style_str);
        f.railway_kind = kind_str;
        f.road_id = Some(road.id.0);
        f.layer = Some(road.layer);
        f.lod = lod_str;
        f.gauge = Some(gauge);
        f.embedded = true;
    }
}

/// Renders continuous curved map-style railway connectors across intersections and switches.
pub(super) fn render_map_style_intersection(
    streets: &StreetNetwork,
    intersection: &Intersection,
    explicit_rails: &[ExplicitRailEntry<'_>],
    gps: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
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
    let mut has_non_rail = false;
    let mut has_driveable_road = false;
    for r in &intersection.roads {
        let road = &streets.roads[r];
        if let Some(ref info) = road.railway {
            if !opts.allows_kind(info.kind) || (info.is_tunnel && !opts.include_tunnels) {
                continue;
            }
            if let Some(arm) = RailArm::from_road(road, info, intersection.id) {
                arms.push(arm);
            }
        } else {
            has_non_rail = true;
            if road.lane_specs_ltr.iter().any(|l| {
                matches!(
                    l.lt,
                    LaneType::Driving | LaneType::Bus | LaneType::SharedLeftTurn
                )
            }) {
                has_driveable_road = true;
            }
        }
    }

    // Physical non-MapEdge dead-end termini emit crisp perpendicular T-cap bars in both
    // Cartographic and TransitMap styles so terminal sidings read distinctly from clipped edges.
    if arms.len() == 1 && !has_non_rail {
        if intersection.kind != IntersectionKind::MapEdge
            && opts.draw_rails
            && !arms[0].info.embedded
        {
            let arm = &arms[0];
            let first_idx = out.len();
            let (cap_len, cap_thick) = match (arm.info.kind, opts.lod) {
                (RailwayKind::Tram | RailwayKind::NarrowGauge | RailwayKind::Miniature, RailwayLod::Low) => (1.50, 0.44),
                (RailwayKind::Tram | RailwayKind::NarrowGauge | RailwayKind::Miniature, _) => (1.35, 0.34),
                (_, RailwayLod::Low) => (1.95, 0.46),
                (_, RailwayLod::Medium) => (1.80, 0.38),
                (_, RailwayLod::High | RailwayLod::CloseUp3D) => (1.68, 0.34),
            };
            let mut terminus_polys = FlatPolygons::new();
            for &(pt, (ux, uy)) in &arm.tracks {
                let tip = Pt2D::new(pt.x() + ux * 0.14, pt.y() + uy * 0.14);
                append_oriented_rect(tip, ux, uy, cap_len, cap_thick, gps, &mut terminus_polys);
            }
            push_flat_polygons(
                out,
                terminus_polys,
                "rail map terminus",
                opts.batch_multi_polygons,
            );
            let style_str = opts.style.as_str();
            stamp_intersection_props(
                &mut out[first_idx..],
                intersection.id.0,
                arm.info,
                arm.layer,
                opts.lod,
            );
            for f in &mut out[first_idx..] {
                f.style = Some(style_str);
            }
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
    let all_bridge = !has_non_rail && arms.iter().all(|a| a.info.is_bridge && !a.info.embedded);
    let is_cartographic_grade_crossing = opts.style == RailwayStyle::Cartographic
        && opts.draw_rails
        && has_driveable_road
        && !primary_info.embedded
        && !primary_info.is_bridge
        && !primary_info.is_tunnel;

    let mut bridge_decks = FlatPolygons::new();
    let mut bridge_casings = FlatPolygons::new();
    let mut casings = FlatPolygons::new();
    let mut lines = FlatPolygons::new();
    let mut dashes = FlatPolygons::new();
    let mut ticks = FlatPolygons::new();
    let mut tram_casings = FlatPolygons::new();
    let mut tram_lines = FlatPolygons::new();
    let mut tunnels = FlatPolygons::new();
    let mut transit_halos = FlatPolygons::new();
    let mut transit_lines = FlatPolygons::new();
    let mut transit_highlights = FlatPolygons::new();
    let mut crossing_halos = FlatPolygons::new();
    let mut crossing_marks = FlatPolygons::new();

    if all_bridge && opts.draw_rails {
        let pts = intersection.polygon.get_outer_ring().points();
        if pts.len() >= 4 {
            let start = bridge_decks.coords.len();
            bridge_decks.coords.reserve(pts.len());
            for p in pts {
                bridge_decks.coords.push(gps.project_xy(p.x(), p.y()));
            }
            bridge_decks.finish_ring(start);
        }
    }

    for (ia, ib) in pairs {
        let a = &arms[ia];
        let b = &arms[ib];
        let info = a.info;
        let matched = match_arm_tracks(a, b);
        let n_matched = matched.len();
        for (track_idx, ((pa, da), (pb, db))) in matched.into_iter().enumerate() {
            let d = pa.dist_to(pb).inner_meters();
            if d < 0.05 || d > 80.0 {
                continue;
            }
            let out_dir = (-db.0, -db.1);
            let Some(curve) = build_connector_polyline(pa, da, pb, out_dir, opts.lod) else {
                continue;
            };
            if all_bridge && arms.len() == 2 && opts.draw_rails {
                let is_outer_neg = track_idx == 0;
                let is_outer_pos = track_idx + 1 == n_matched;
                if is_outer_neg || is_outer_pos {
                    if let Some(spine) = RibbonSpine::from_polyline(&curve) {
                        let half_w = map_bridge_half_width(info, 1, opts);
                        let line_w = map_bridge_casing_width(opts.lod);
                        let seam_sides = if opts.unify_parallel_corridors {
                            detect_parallel_sides(
                                &curve,
                                &[a.road_id, b.road_id],
                                primary_layer,
                                info.kind.default_bed_width_meters() * 0.5,
                                true,
                                explicit_rails,
                            )
                        } else {
                            ParallelSides::default()
                        };
                        if is_outer_neg && !seam_sides.neg {
                            spine.append_offset_ring(-half_w, line_w, gps, &mut bridge_casings);
                        }
                        if is_outer_pos && !seam_sides.pos {
                            spine.append_offset_ring(half_w, line_w, gps, &mut bridge_casings);
                        }
                    }
                }
            }
            if is_cartographic_grade_crossing {
                append_map_grade_crossing_x(
                    &curve,
                    opts.lod,
                    gps,
                    &mut crossing_halos,
                    &mut crossing_marks,
                );
            }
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
        bridge_decks,
        bridge_casings,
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
    push_flat_polygons(
        out,
        crossing_halos,
        "rail map crossing halo",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        crossing_marks,
        "rail map crossing",
        opts.batch_multi_polygons,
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
        f.style = Some(style_str);
    }
}

/// Emits a compact cartographic St. Andrew's Cross (`X`) centered on a dedicated rail-road grade
/// crossing, backed by a crisp white halo so the symbol reads cleanly over track dashes/ticks.
fn append_map_grade_crossing_x(
    curve: &PolyLine,
    lod: RailwayLod,
    gps: &GpsProjector,
    out_halo: &mut FlatPolygons,
    out_cross: &mut FlatPolygons,
) {
    let total_len = curve.length().inner_meters();
    if total_len < 1.5 {
        return;
    }
    let target = total_len * 0.5;
    let mut dist = 0.0;
    let mut mid_sample: Option<(Pt2D, f64, f64)> = None;
    for pair in curve.points().windows(2) {
        let (p0, p1) = (pair[0], pair[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let seg = dx.hypot(dy);
        if seg < 1e-6 {
            continue;
        }
        if dist + seg >= target {
            let f = ((target - dist) / seg).clamp(0.0, 1.0);
            mid_sample = Some((
                Pt2D::new(p0.x() + dx * f, p0.y() + dy * f),
                dx / seg,
                dy / seg,
            ));
            break;
        }
        dist += seg;
    }
    let Some((pt, ux, uy)) = mid_sample else {
        return;
    };
    let (bar_len, bar_thick, halo_pad) = match lod {
        RailwayLod::Low => (2.50, 0.42, 0.24),
        RailwayLod::Medium => (2.20, 0.36, 0.22),
        RailwayLod::High | RailwayLod::CloseUp3D => (2.00, 0.32, 0.20),
    };
    const S45: f64 = std::f64::consts::FRAC_1_SQRT_2;
    let nx = -uy;
    let ny = ux;
    for sign in [-1.0_f64, 1.0_f64] {
        let dx = (ux + sign * nx) * S45;
        let dy = (uy + sign * ny) * S45;
        append_oriented_rect(
            pt,
            dx,
            dy,
            bar_thick + halo_pad * 2.0,
            bar_len + halo_pad * 2.0,
            gps,
            out_halo,
        );
        append_oriented_rect(pt, dx, dy, bar_thick, bar_len, gps, out_cross);
    }
}

fn map_bridge_half_width(
    info: &RailwayInfo,
    num_tracks: usize,
    opts: &RailwayRenderOptions,
) -> f64 {
    let track_span = if num_tracks > 1 {
        let spacing = (info.gauge_meters + 1.8).max(3.2);
        (num_tracks - 1) as f64 * spacing
    } else {
        0.0
    };
    let margin = match (opts.style, opts.cartographic_pattern, opts.lod) {
        (RailwayStyle::Cartographic, CartographicPattern::CrossTicks, RailwayLod::Low) => 1.50,
        (RailwayStyle::Cartographic, CartographicPattern::CrossTicks, _) => 1.35,
        (RailwayStyle::Cartographic, _, RailwayLod::Low) => 1.25,
        (RailwayStyle::Cartographic, _, _) => 1.10,
        (RailwayStyle::TransitMap, _, RailwayLod::Low) => 1.30,
        (RailwayStyle::TransitMap, _, _) => 1.15,
        _ => 1.15,
    };
    track_span * 0.5 + margin
}

fn map_bridge_casing_width(lod: RailwayLod) -> f64 {
    match lod {
        RailwayLod::Low => 0.34,
        RailwayLod::Medium => 0.28,
        RailwayLod::High | RailwayLod::CloseUp3D => 0.24,
    }
}

/// Emits classic cartographic bridge deck masks, flanking bridge parapet casing lines, and
/// 45-degree flared abutment wing-walls at true bridge-to-ground transitions. When `bridge_sides`
/// reports an adjacent parallel bridge span on the left (`neg`) or right (`pos`), the interior
/// parapet casing and wing-wall are suppressed and the bridge deck mask extends seamlessly across
/// the shared gap.
#[allow(clippy::too_many_arguments)]
fn append_map_bridge_casings(
    streets: &StreetNetwork,
    road: &Road,
    center: &PolyLine,
    info: &RailwayInfo,
    num_tracks: usize,
    bridge_sides: ParallelSides,
    gps: &GpsProjector,
    opts: &RailwayRenderOptions,
    bridge_decks: &mut FlatPolygons,
    bridge_casings: &mut FlatPolygons,
) {
    let Some(spine) = RibbonSpine::from_polyline(center) else {
        return;
    };
    let half_w = map_bridge_half_width(info, num_tracks, opts);
    let line_w = map_bridge_casing_width(opts.lod);

    if bridge_sides.neg || bridge_sides.pos {
        let left_ext = if bridge_sides.neg {
            (bridge_sides.neg_dist * 0.5 + 0.15).clamp(half_w, half_w + 2.5)
        } else {
            half_w
        };
        let right_ext = if bridge_sides.pos {
            (bridge_sides.pos_dist * 0.5 + 0.15).clamp(half_w, half_w + 2.5)
        } else {
            half_w
        };
        spine.append_offset_ring(
            (right_ext - left_ext) * 0.5,
            left_ext + right_ext,
            gps,
            bridge_decks,
        );
    } else {
        spine.append_centered_ring(half_w * 2.0, gps, bridge_decks);
    }

    if !bridge_sides.neg {
        spine.append_offset_ring(-half_w, line_w, gps, bridge_casings);
    }
    if !bridge_sides.pos {
        spine.append_offset_ring(half_w, line_w, gps, bridge_casings);
    }
    if bridge_sides.neg && bridge_sides.pos {
        return;
    }

    // Add 45-degree flared abutment wing-walls only on exterior sides at genuine bridge-to-ground
    // transitions (never at MapEdge boundaries or mid-viaduct bridge-to-bridge seams).
    let wing_len = match opts.lod {
        RailwayLod::Low => 1.35,
        RailwayLod::Medium => 1.15,
        RailwayLod::High | RailwayLod::CloseUp3D => 1.00,
    };
    // Note: `first_line().reversed()` flips the local tangent relative to `center`, so its local
    // normal `(-uy, ux)` is negated relative to `bridge_sides` (`at_src = true`).
    let ends = [
        (road.src_i, center.first_line().reversed(), true),
        (road.dst_i, center.last_line(), false),
    ];
    for (inter_id, outward_line, at_src) in ends {
        let inter = &streets.intersections[&inter_id];
        if inter.kind == IntersectionKind::MapEdge {
            continue;
        }
        let continues_on_bridge = inter.roads.iter().any(|&r| {
            r != road.id
                && streets.roads[&r]
                    .railway
                    .as_ref()
                    .is_some_and(|ri| ri.is_bridge)
        });
        if continues_on_bridge {
            continue;
        }
        let dx = outward_line.pt2().x() - outward_line.pt1().x();
        let dy = outward_line.pt2().y() - outward_line.pt1().y();
        let len = dx.hypot(dy);
        if len < 1e-6 {
            continue;
        }
        let ux = dx / len;
        let uy = dy / len;
        let nx = -uy;
        let ny = ux;
        let end_pt = outward_line.pt2();

        const S45: f64 = std::f64::consts::FRAC_1_SQRT_2;
        for side in [-1.0_f64, 1.0_f64] {
            let center_side = if at_src { -side } else { side };
            if (center_side < 0.0 && bridge_sides.neg) || (center_side > 0.0 && bridge_sides.pos) {
                continue;
            }
            let corner = Pt2D::new(
                end_pt.x() + nx * (side * half_w),
                end_pt.y() + ny * (side * half_w),
            );
            // Wing flares outward at 45 degrees: `(ux + side * nx) / sqrt(2)`.
            let wx = (ux + side * nx) * S45;
            let wy = (uy + side * ny) * S45;
            let mid = Pt2D::new(
                corner.x() + wx * (wing_len * 0.5),
                corner.y() + wy * (wing_len * 0.5),
            );
            // `append_oriented_rect` puts `thickness` along `(wx, wy)` and `length` perpendicular.
            append_oriented_rect(mid, wx, wy, line_w, wing_len, gps, bridge_casings);
        }
    }
}

struct MapGeometryBuckets<'a> {
    casings: &'a mut FlatPolygons,
    lines: &'a mut FlatPolygons,
    dashes: &'a mut FlatPolygons,
    ticks: &'a mut FlatPolygons,
    tram_casings: &'a mut FlatPolygons,
    tram_lines: &'a mut FlatPolygons,
    tunnels: &'a mut FlatPolygons,
    transit_halos: &'a mut FlatPolygons,
    transit_lines: &'a mut FlatPolygons,
    transit_highlights: &'a mut FlatPolygons,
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
        let (w, dash, gap) = match opts.lod {
            RailwayLod::Low => (0.90, 4.5, 4.5),
            RailwayLod::Medium => (0.75, 3.0, 3.0),
            RailwayLod::High | RailwayLod::CloseUp3D => (0.65, 2.2, 2.2),
        };
        append_dash_rings(track, dash, gap, w, gps, b.tunnels);
        return;
    }

    if kind == RailwayKind::Tram {
        match opts.cartographic_pattern {
            CartographicPattern::AlternatingDash => {
                let Some(spine) = RibbonSpine::from_polyline(track) else {
                    return;
                };
                match opts.lod {
                    RailwayLod::Low => {
                        spine.append_centered_ring(0.78, gps, b.tram_casings);
                        spine.append_centered_ring(0.42, gps, b.tram_lines);
                    }
                    RailwayLod::Medium => {
                        spine.append_centered_ring(0.70, gps, b.tram_casings);
                        spine.append_centered_ring(0.34, gps, b.tram_lines);
                    }
                    RailwayLod::High | RailwayLod::CloseUp3D => {
                        spine.append_centered_ring(1.35, gps, b.tram_casings);
                        for side in [-1.0, 1.0] {
                            spine.append_offset_ring(side * 0.42, 0.22, gps, b.tram_lines);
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
                if let Some(spine) = RibbonSpine::from_polyline(track) {
                    spine.append_centered_ring(spine_w, gps, b.tram_lines);
                }
                append_phase_locked_ticks(track, tick_spacing, tick_len, tick_w, gps, b.ticks);
            }
        }
        return;
    }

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
            if let Some(spine) = RibbonSpine::from_polyline(track) {
                spine.append_centered_ring(casing_w, gps, b.casings);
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
            if let Some(spine) = RibbonSpine::from_polyline(track) {
                spine.append_centered_ring(spine_w, gps, b.lines);
            }
            append_phase_locked_ticks(track, spacing, tick_len, tick_w, gps, b.ticks);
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
        RailwayKind::Subway => 1.0,
        RailwayKind::LightRail => 0.94,
        RailwayKind::Tram => 0.86,
        RailwayKind::NarrowGauge | RailwayKind::Monorail | RailwayKind::Funicular => 0.84,
        RailwayKind::Miniature => 0.58,
    };

    let (halo_w, line_w) = match opts.lod {
        RailwayLod::Low => (1.85 * kind_scale, 1.12 * kind_scale),
        RailwayLod::Medium => (1.60 * kind_scale, 0.94 * kind_scale),
        RailwayLod::High | RailwayLod::CloseUp3D => (1.42 * kind_scale, 0.84 * kind_scale),
    };

    if is_tunnel {
        append_dash_rings(track, 3.5, 3.5, line_w, gps, b.tunnels);
        return;
    }

    let Some(spine) = RibbonSpine::from_polyline(track) else {
        return;
    };
    spine.append_centered_ring(halo_w, gps, b.transit_halos);
    spine.append_centered_ring(line_w, gps, b.transit_lines);
    // Reserve subtle inner dashes for mainline heavy/preserved rail at High/CloseUp3D so rapid
    // transit, light rail, and streetcars stay bold, saturated, solid bands (like modern transit maps).
    if matches!(opts.lod, RailwayLod::High | RailwayLod::CloseUp3D)
        && matches!(kind, RailwayKind::Rail | RailwayKind::Preserved)
    {
        let hi_w = (line_w * 0.28).max(0.14);
        append_dash_rings(track, 2.8, 2.8, hi_w, gps, b.transit_highlights);
    }
}

#[allow(clippy::too_many_arguments)]
fn flush_map_buckets(
    out: &mut Vec<RailFeature>,
    batch: bool,
    bridge_decks: FlatPolygons,
    bridge_casings: FlatPolygons,
    casings: FlatPolygons,
    lines: FlatPolygons,
    dashes: FlatPolygons,
    ticks: FlatPolygons,
    tram_casings: FlatPolygons,
    tram_lines: FlatPolygons,
    tunnels: FlatPolygons,
    transit_halos: FlatPolygons,
    transit_lines: FlatPolygons,
    transit_highlights: FlatPolygons,
) {
    push_flat_polygons(out, bridge_decks, "rail map bridge deck", batch);
    push_flat_polygons(out, casings, "rail map casing", batch);
    push_flat_polygons(out, tram_casings, "tram map casing", batch);
    push_flat_polygons(out, transit_halos, "transit map halo", batch);
    push_flat_polygons(out, bridge_casings, "rail map bridge", batch);
    push_flat_polygons(out, lines, "rail map line", batch);
    push_flat_polygons(out, tram_lines, "tram map line", batch);
    push_flat_polygons(out, transit_lines, "transit map line", batch);
    push_flat_polygons(out, dashes, "rail map dash", batch);
    push_flat_polygons(out, ticks, "rail map tick", batch);
    push_flat_polygons(out, transit_highlights, "transit map highlight", batch);
    push_flat_polygons(out, tunnels, "rail map tunnel", batch);
}

/// Snaps a polyline's dominant chord direction to one of 4 global canonical axes (0°, 45°, 90°,
/// 135°). Adjacent OSM ways and parallel tracks in the same corridor sector share the exact same
/// world coordinate projection, locking alternating dashes and cross-ticks seamlessly across seams
/// regardless of way digitization direction.
fn nearest_corridor_axis(pts: &[Pt2D]) -> (f64, f64) {
    let mut dx = pts[pts.len() - 1].x() - pts[0].x();
    let mut dy = pts[pts.len() - 1].y() - pts[0].y();
    if dx.hypot(dy) < 1e-4 {
        for w in pts.windows(2) {
            let sx = w[1].x() - w[0].x();
            let sy = w[1].y() - w[0].y();
            if sx.hypot(sy) > 1e-4 {
                dx = sx;
                dy = sy;
                break;
            }
        }
    }
    const S45: f64 = std::f64::consts::FRAC_1_SQRT_2;
    const AXES: [(f64, f64); 4] = [(1.0, 0.0), (S45, S45), (0.0, 1.0), (-S45, S45)];
    let mut best = AXES[0];
    let mut best_dot = -1.0;
    for &(ax, ay) in &AXES {
        let d = (dx * ax + dy * ay).abs();
        if d > best_dot {
            best_dot = d;
            best = (ax, ay);
        }
    }
    best
}

/// Single-pass O(V + D) world-phase-locked dash generator directly into `FlatPolygons`.
/// Keeps alternating dashes continuous across road/bridge/intersection seams even when adjacent
/// OSM ways are digitized in opposite directions.
pub(super) fn append_dash_rings(
    track: &PolyLine,
    dash_len: f64,
    gap_len: f64,
    width: f64,
    gps: &GpsProjector,
    out_polys: &mut FlatPolygons,
) {
    let pts = track.points();
    if pts.len() < 2 || dash_len <= 0.0 || width <= 0.0 {
        return;
    }
    let total_len = track.length().inner_meters();
    if total_len < 0.05 {
        return;
    }

    let period = dash_len + gap_len;
    let est = (total_len / period.max(0.1)).ceil() as usize + 2;
    out_polys.reserve_rects(est);

    let (ax, ay) = nearest_corridor_axis(pts);
    let mut s_cur = pts[0].x() * ax + pts[0].y() * ay;
    let mut cur_pts: Vec<Pt2D> = Vec::with_capacity(8);

    for pair in pts.windows(2) {
        let (p0, p1) = (pair[0], pair[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let seg_len = dx.hypot(dy);
        if seg_len < 1e-6 {
            continue;
        }

        let ds_proj = dx * ax + dy * ay;
        let (s_start, s_end) = if ds_proj.abs() >= seg_len * 0.72 {
            (p0.x() * ax + p0.y() * ay, p1.x() * ax + p1.y() * ay)
        } else {
            (s_cur, s_cur + seg_len)
        };
        let ds = s_end - s_start;
        if ds.abs() < 1e-6 {
            continue;
        }
        let inv_ds = 1.0 / ds;
        let dir = ds.signum();

        let mut s = s_start;
        while (s_end - s) * dir > 1e-6 {
            let mut p = s.rem_euclid(period);
            if p >= period - 1e-6 {
                p = 0.0;
            }
            let (now_dash, s_next) = if dir > 0.0 {
                if p < dash_len - 1e-6 {
                    (true, (s + (dash_len - p)).min(s_end))
                } else {
                    (false, (s + (period - p)).min(s_end))
                }
            } else if p > 1e-6 && p <= dash_len + 1e-6 {
                (true, (s - p).max(s_end))
            } else if p <= 1e-6 {
                (false, (s - gap_len).max(s_end))
            } else {
                (false, (s - (p - dash_len)).max(s_end))
            };

            if (s_next - s).abs() < 1e-7 {
                break;
            }

            if now_dash {
                if cur_pts.is_empty() {
                    let f0 = ((s - s_start) * inv_ds).clamp(0.0, 1.0);
                    cur_pts.push(Pt2D::new(p0.x() + dx * f0, p0.y() + dy * f0));
                }
                let f1 = ((s_next - s_start) * inv_ds).clamp(0.0, 1.0);
                cur_pts.push(Pt2D::new(p0.x() + dx * f1, p0.y() + dy * f1));
                if (s_end - s_next).abs() > 1e-6 {
                    append_fast_strip_ring(&cur_pts, width, gps, out_polys);
                    cur_pts.clear();
                }
            } else if cur_pts.len() >= 2 {
                append_fast_strip_ring(&cur_pts, width, gps, out_polys);
                cur_pts.clear();
            } else {
                cur_pts.clear();
            }

            s = s_next;
        }
        s_cur = s_end;
    }

    if cur_pts.len() >= 2 {
        append_fast_strip_ring(&cur_pts, width, gps, out_polys);
    }
}

/// Single-pass O(V + T) world-phase-locked cross-tick generator directly into `FlatPolygons`.
/// Keeps perpendicular cartographic ticks uniformly spaced across seams and synchronized across
/// parallel double/quad tracks without double-ticking at shared endpoints.
fn append_phase_locked_ticks(
    track: &PolyLine,
    spacing: f64,
    tick_len: f64,
    tick_w: f64,
    gps: &GpsProjector,
    out_polys: &mut FlatPolygons,
) {
    let pts = track.points();
    if pts.len() < 2 || spacing <= 0.0 {
        return;
    }
    let total_len = track.length().inner_meters();
    if total_len < tick_w * 1.2 {
        return;
    }

    let est = (total_len / spacing).ceil().max(0.0) as usize + 1;
    out_polys.reserve_rects(est);

    let (ax, ay) = nearest_corridor_axis(pts);
    let hl = tick_len * 0.5;
    let hw = tick_w * 0.5;
    let mut s_cur = pts[0].x() * ax + pts[0].y() * ay;

    for pair in pts.windows(2) {
        let (p0, p1) = (pair[0], pair[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let seg_len = dx.hypot(dy);
        if seg_len < 1e-6 {
            continue;
        }

        let ds_proj = dx * ax + dy * ay;
        let (s_start, s_end) = if ds_proj.abs() >= seg_len * 0.72 {
            (p0.x() * ax + p0.y() * ay, p1.x() * ax + p1.y() * ay)
        } else {
            (s_cur, s_cur + seg_len)
        };
        let ds = s_end - s_start;
        if ds.abs() < 1e-6 {
            continue;
        }

        let inv_len = 1.0 / seg_len;
        let ux = dx * inv_len;
        let uy = dy * inv_len;
        let tx = ux * hw;
        let ty = uy * hw;
        let nx = -uy * hl;
        let ny = ux * hl;

        // Half-open `[s_lo, s_hi)` on global `s` ensures a tick landing on a shared seam vertex is
        // emitted once even when adjacent OSM ways are digitized in opposite directions.
        let s_lo = s_start.min(s_end);
        let s_hi = s_start.max(s_end);
        let k_start = (s_lo / spacing).ceil() as i64;
        let k_end = ((s_hi - 1e-5) / spacing).floor() as i64;
        let inv_ds = 1.0 / ds;

        for k in k_start..=k_end {
            let s_tick = k as f64 * spacing;
            let frac = ((s_tick - s_start) * inv_ds).clamp(0.0, 1.0);
            let cx = p0.x() + dx * frac;
            let cy = p0.y() + dy * frac;

            let c0 = gps.project_xy(cx - tx - nx, cy - ty - ny);
            let c1 = gps.project_xy(cx + tx - nx, cy + ty - ny);
            let c2 = gps.project_xy(cx + tx + nx, cy + ty + ny);
            let c3 = gps.project_xy(cx - tx + nx, cy - ty + ny);
            out_polys.push_rect(c0, c1, c2, c3);
        }

        s_cur = s_end;
    }
}

/// Appends a fast mitered/beveled ribbon ring directly into `FlatPolygons` (zero earcut).
fn append_fast_strip_ring(
    pts: &[Pt2D],
    width: f64,
    gps: &GpsProjector,
    out_polys: &mut FlatPolygons,
) {
    if pts.len() < 2 {
        return;
    }
    let hw = width / 2.0;

    // Fast O(1) zero-allocation path for straight 2-point segments (majority of dashes).
    if pts.len() == 2 {
        let (p0, p1) = (pts[0], pts[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let len = dx.hypot(dy);
        if len < 1e-4 {
            return;
        }
        let nx = (-dy / len) * hw;
        let ny = (dx / len) * hw;
        let c0 = gps.project_xy(p0.x() - nx, p0.y() - ny);
        let c1 = gps.project_xy(p1.x() - nx, p1.y() - ny);
        let c2 = gps.project_xy(p1.x() + nx, p1.y() + ny);
        let c3 = gps.project_xy(p0.x() + nx, p0.y() + ny);
        out_polys.push_rect(c0, c1, c2, c3);
        return;
    }

    let mut clean: Vec<Pt2D> = Vec::with_capacity(pts.len());
    for &p in pts {
        if clean
            .last()
            .is_none_or(|prev| (p.x() - prev.x()).hypot(p.y() - prev.y()) > 1e-3)
        {
            clean.push(p);
        }
    }
    if clean.len() < 2 {
        return;
    }

    let n_segs = clean.len() - 1;
    let mut normals: Vec<(f64, f64)> = Vec::with_capacity(n_segs);
    for w in clean.windows(2) {
        let dx = w[1].x() - w[0].x();
        let dy = w[1].y() - w[0].y();
        let len = dx.hypot(dy);
        normals.push((-dy / len, dx / len));
    }

    let start = out_polys.coords.len();
    let n = clean.len();
    out_polys.coords.reserve(n * 2 + 1);
    let mut right: Vec<[f64; 2]> = Vec::with_capacity(n);

    for idx in 0..n {
        let (nx, ny) = if idx == 0 {
            normals[0]
        } else if idx == n - 1 {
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
                let (ux, uy) = (bx / blen, by / blen);
                let dot = (ux * n0x + uy * n0y).max(0.5);
                (ux / dot, uy / dot)
            }
        };
        let p = clean[idx];
        out_polys
            .coords
            .push(gps.project_xy(p.x() + nx * hw, p.y() + ny * hw));
        right.push(gps.project_xy(p.x() - nx * hw, p.y() - ny * hw));
    }
    for pt in right.into_iter().rev() {
        out_polys.coords.push(pt);
    }
    if let Some(&first) = out_polys.coords.get(start) {
        out_polys.coords.push(first);
    }
    out_polys.finish_ring(start);
}
