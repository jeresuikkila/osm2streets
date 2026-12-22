use anyhow::Result;
use geojson::{Feature, Geometry, Value as GeoValue};
use geom::{Distance, GPSBounds, PolyLine, Pt2D};
use serde::{Deserialize, Serialize};

use super::{serialize_features, Filter};
use crate::railway::{RailwayElectrification, RailwayInfo, RailwayKind, RailwaySurface};
use crate::{LaneType, Road, StreetNetwork};

/// Level of detail for railway geometry generation.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum RailwayLod {
    /// Regional / zoomed-out view: simplified corridor lines, no sleepers, grooves, or 3rd rail.
    Low,
    /// City / neighborhood view: track bed, true-gauge dual rails, and coarser sleepers.
    Medium,
    /// Street-level close-up: full sleeper density, streetcar flangeway grooves, electrification
    /// conductor rails, and multi-track detail.
    High,
}

impl RailwayLod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }
}

/// Generator flags and LOD settings controlling railway and streetcar rendering.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RailwayRenderOptions {
    pub lod: RailwayLod,

    /// Include streetcars / tramways (`railway=tram`).
    pub include_trams: bool,
    /// Include light rail (`railway=light_rail`).
    pub include_light_rail: bool,
    /// Include heavy / mainline / freight rail (`railway=rail`).
    pub include_heavy_rail: bool,
    /// Include rapid transit / metro (`railway=subway`).
    pub include_subways: bool,
    /// Include narrow gauge, monorail, funicular, preserved, and miniature railways.
    pub include_other_railways: bool,
    /// Include railways tagged `tunnel=yes`.
    pub include_tunnels: bool,
    /// Render flush tracks on regular highways tagged `embedded_rails=*`.
    pub include_embedded_on_roads: bool,

    /// Render ballast, paved, grass, concrete slab, or bridge deck track beds.
    pub draw_track_bed: bool,
    /// Render a track bed strip underneath embedded streetcar tracks (`embedded=yes`).
    /// Off by default so embedded streetcar grooves and rails sit flush on the street surface
    /// without covering road markings.
    pub draw_embedded_track_bed: bool,
    /// Render sleepers / ties on ballasted and slab tracks.
    pub draw_sleepers: bool,
    /// Render steel running rails (or monorail beam / Low-LOD corridor).
    pub draw_rails: bool,
    /// Render dark flangeway groove channels alongside embedded streetcar rails.
    pub draw_tram_grooves: bool,
    /// Render ground-level third / fourth conductor rails and funicular haulage cables.
    pub draw_electrification: bool,

    /// Batch repeated geometry per road (e.g. all sleepers on a road) into `MultiPolygon`
    /// features. Dramatically reduces feature count, JSON size, and rendering time.
    pub batch_multi_polygons: bool,
    /// Ramer-Douglas-Peucker simplification tolerance in metres before shifting/polygonizing.
    /// Set to `0.0` to disable extra simplification.
    pub simplify_tolerance_meters: f64,
    /// Override sleeper spacing in metres; `0.0` selects an automatic spacing based on LOD and
    /// railway kind.
    pub sleeper_spacing_meters: f64,
}

impl Default for RailwayRenderOptions {
    fn default() -> Self {
        Self::for_lod(RailwayLod::High)
    }
}

impl RailwayRenderOptions {
    /// Returns tuned generator defaults for the requested level of detail.
    pub fn for_lod(lod: RailwayLod) -> Self {
        match lod {
            RailwayLod::Low => Self {
                lod,
                include_trams: true,
                include_light_rail: true,
                include_heavy_rail: true,
                include_subways: true,
                include_other_railways: true,
                include_tunnels: false,
                include_embedded_on_roads: false,
                draw_track_bed: true,
                draw_embedded_track_bed: false,
                draw_sleepers: false,
                draw_rails: true,
                draw_tram_grooves: false,
                draw_electrification: false,
                batch_multi_polygons: true,
                simplify_tolerance_meters: 0.35,
                sleeper_spacing_meters: 0.0,
            },
            RailwayLod::Medium => Self {
                lod,
                include_trams: true,
                include_light_rail: true,
                include_heavy_rail: true,
                include_subways: true,
                include_other_railways: true,
                include_tunnels: false,
                include_embedded_on_roads: false,
                draw_track_bed: true,
                draw_embedded_track_bed: false,
                draw_sleepers: true,
                draw_rails: true,
                draw_tram_grooves: false,
                draw_electrification: false,
                batch_multi_polygons: true,
                simplify_tolerance_meters: 0.15,
                sleeper_spacing_meters: 0.0,
            },
            RailwayLod::High => Self {
                lod,
                include_trams: true,
                include_light_rail: true,
                include_heavy_rail: true,
                include_subways: true,
                include_other_railways: true,
                include_tunnels: false,
                include_embedded_on_roads: false,
                draw_track_bed: true,
                draw_embedded_track_bed: false,
                draw_sleepers: true,
                draw_rails: true,
                draw_tram_grooves: true,
                draw_electrification: true,
                batch_multi_polygons: true,
                simplify_tolerance_meters: 0.0,
                sleeper_spacing_meters: 0.0,
            },
        }
    }

    pub fn allows_kind(&self, kind: RailwayKind) -> bool {
        match kind {
            RailwayKind::Tram => self.include_trams,
            RailwayKind::LightRail => self.include_light_rail,
            RailwayKind::Rail => self.include_heavy_rail,
            RailwayKind::Subway => self.include_subways,
            RailwayKind::NarrowGauge
            | RailwayKind::Monorail
            | RailwayKind::Funicular
            | RailwayKind::Preserved
            | RailwayKind::Miniature => self.include_other_railways,
        }
    }
}

impl StreetNetwork {
    /// Generates GeoJSON for streetcars and all other railways according to `opts` (LOD & flags).
    pub fn to_railways_geojson(
        &self,
        filter: &Filter,
        opts: &RailwayRenderOptions,
    ) -> Result<String> {
        serialize_features(self.railway_features(filter, opts)?)
    }

    /// Feature-list renderer for streetcars and other railways, supporting LODs and flags.
    pub fn railway_features(
        &self,
        filter: &Filter,
        opts: &RailwayRenderOptions,
    ) -> Result<Vec<Feature>> {
        let mut features = Vec::new();
        let gps = &self.gps_bounds;

        for road in filter.roads(self) {
            if let Some(ref info) = road.railway {
                if !opts.allows_kind(info.kind) {
                    continue;
                }
                if info.is_tunnel && !opts.include_tunnels {
                    continue;
                }
                render_railway_road(road, info, gps, opts, &mut features);
            } else if opts.include_embedded_on_roads {
                if let Some(kind) = road.embedded_rails {
                    if opts.allows_kind(kind) {
                        render_embedded_rails_on_highway(road, kind, gps, opts, &mut features);
                    }
                }
            }
        }

        Ok(features)
    }
}

fn render_railway_road(
    road: &Road,
    info: &RailwayInfo,
    gps: &GPSBounds,
    opts: &RailwayRenderOptions,
    out: &mut Vec<Feature>,
) {
    let center = maybe_simplify(&road.center_line, opts.simplify_tolerance_meters);
    if center.length() < Distance::meters(0.05) {
        return;
    }

    let first_idx = out.len();

    // Parallel track centerlines (usually 1, or N when OSM tags `tracks=N` on a single way).
    let track_centers = compute_track_centers(&center, info);

    // 1. Track bed (ballast / paved streetcar bed / grass / concrete slab / bridge deck).
    let should_draw_bed = opts.draw_track_bed && (!info.embedded || opts.draw_embedded_track_bed);
    if should_draw_bed {
        let bed_type = match info.surface {
            RailwaySurface::Ballast => "rail ballast",
            RailwaySurface::Paved => "rail bed paved",
            RailwaySurface::Grass => "rail bed grass",
            RailwaySurface::ConcreteSlab => "rail bed concrete",
            RailwaySurface::BridgeDeck => "rail bridge deck",
        };
        let bed_width = track_bed_width(info, road, track_centers.len());
        if let Some(ring) = polyline_ribbon_ring(&center, bed_width, gps) {
            let mut f = Feature::from(Geometry::new(GeoValue::Polygon(vec![ring])));
            f.set_property("type", bed_type);
            out.push(f);
        }
    }

    // 2. Sleepers / ties (skipped on embedded paved streetcars, grassy track, monorails, and Low LOD).
    if opts.draw_sleepers && should_draw_sleepers(info) {
        let (spacing, length, width) = sleeper_dimensions(info, opts);
        let sleeper_type = match (info.kind, info.surface) {
            (RailwayKind::LightRail | RailwayKind::Subway, _)
            | (_, RailwaySurface::ConcreteSlab) => "rail sleeper concrete",
            _ => "rail sleeper",
        };

        let mut sleeper_polys: Vec<Vec<Vec<Vec<f64>>>> = Vec::new();
        for track in &track_centers {
            append_sleeper_rings(track, spacing, length, width, gps, &mut sleeper_polys);
        }
        push_polygons(out, sleeper_polys, sleeper_type, opts.batch_multi_polygons);
    }

    // 3. Running rails (plus streetcar flangeway grooves and electrification conductor rails).
    if opts.draw_rails {
        match opts.lod {
            RailwayLod::Low => {
                let low_width = match info.kind {
                    RailwayKind::Tram => 0.50,
                    RailwayKind::Miniature => 0.35,
                    RailwayKind::Monorail => 0.85,
                    RailwayKind::Rail | RailwayKind::Preserved => 0.75,
                    _ => 0.65,
                };
                let mut rail_polys = Vec::new();
                for track in &track_centers {
                    if let Some(ring) = polyline_ribbon_ring(track, low_width, gps) {
                        rail_polys.push(vec![ring]);
                    }
                }
                push_polygons(out, rail_polys, "rail low", opts.batch_multi_polygons);
            }
            RailwayLod::Medium | RailwayLod::High => {
                if info.kind == RailwayKind::Monorail {
                    let mut beam_polys = Vec::new();
                    for track in &track_centers {
                        if let Some(ring) = polyline_ribbon_ring(track, info.gauge_meters, gps) {
                            beam_polys.push(vec![ring]);
                        }
                    }
                    push_polygons(out, beam_polys, "monorail beam", opts.batch_multi_polygons);
                } else {
                    let rail_w = rail_head_width(info.kind, opts.lod);
                    let half_gauge = info.gauge_meters / 2.0;

                    // Streetcar / embedded flangeway grooves underneath steel rails.
                    if opts.draw_tram_grooves && info.embedded {
                        let groove_w = rail_w + 0.14;
                        let groove_off = (half_gauge - 0.03).max(0.05);
                        let mut groove_polys = Vec::new();
                        for track in &track_centers {
                            for side in [-1.0, 1.0] {
                                if let Some(shifted) = safe_shift(track, side * groove_off) {
                                    if let Some(ring) =
                                        polyline_ribbon_ring(&shifted, groove_w, gps)
                                    {
                                        groove_polys.push(vec![ring]);
                                    }
                                }
                            }
                        }
                        push_polygons(
                            out,
                            groove_polys,
                            "tram groove",
                            opts.batch_multi_polygons,
                        );
                    }

                    // Dual steel running rails at true track gauge.
                    let mut rail_polys = Vec::new();
                    for track in &track_centers {
                        for side in [-1.0, 1.0] {
                            if let Some(shifted) = safe_shift(track, side * half_gauge) {
                                if let Some(ring) = polyline_ribbon_ring(&shifted, rail_w, gps) {
                                    rail_polys.push(vec![ring]);
                                }
                            }
                        }
                    }
                    push_polygons(out, rail_polys, "rail", opts.batch_multi_polygons);

                    // Electrification conductor rails (3rd / 4th rail) & funicular cable.
                    if opts.draw_electrification {
                        if info.kind == RailwayKind::Funicular {
                            let mut cable_polys = Vec::new();
                            for track in &track_centers {
                                if let Some(ring) = polyline_ribbon_ring(track, 0.08, gps) {
                                    cable_polys.push(vec![ring]);
                                }
                            }
                            push_polygons(
                                out,
                                cable_polys,
                                "funicular cable",
                                opts.batch_multi_polygons,
                            );
                        }
                        match info.electrification {
                            Some(RailwayElectrification::ThirdRail) => {
                                let off = half_gauge + 0.40;
                                let mut third_polys = Vec::new();
                                for track in &track_centers {
                                    if let Some(shifted) = safe_shift(track, off) {
                                        if let Some(ring) =
                                            polyline_ribbon_ring(&shifted, 0.12, gps)
                                        {
                                            third_polys.push(vec![ring]);
                                        }
                                    }
                                }
                                push_polygons(
                                    out,
                                    third_polys,
                                    "third rail",
                                    opts.batch_multi_polygons,
                                );
                            }
                            Some(RailwayElectrification::FourthRail) => {
                                let off = half_gauge + 0.40;
                                let mut third_polys = Vec::new();
                                for track in &track_centers {
                                    if let Some(shifted) = safe_shift(track, off) {
                                        if let Some(ring) =
                                            polyline_ribbon_ring(&shifted, 0.12, gps)
                                        {
                                            third_polys.push(vec![ring]);
                                        }
                                    }
                                    if let Some(ring) = polyline_ribbon_ring(track, 0.10, gps) {
                                        third_polys.push(vec![ring]);
                                    }
                                }
                                push_polygons(
                                    out,
                                    third_polys,
                                    "third rail",
                                    opts.batch_multi_polygons,
                                );
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    }

    // Stamp consistent metadata on every feature emitted for this railway road.
    let lod_str = opts.lod.as_str();
    let kind_str = info.kind.as_str();
    for f in &mut out[first_idx..] {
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

/// Renders flush streetcar/tram rails on regular streets tagged `embedded_rails=*`.
fn render_embedded_rails_on_highway(
    road: &Road,
    kind: RailwayKind,
    gps: &GPSBounds,
    opts: &RailwayRenderOptions,
    out: &mut Vec<Feature>,
) {
    if !opts.draw_rails {
        return;
    }
    let lane_centers = road.get_lane_center_lines();
    // Pick the innermost driving/bus lane(s) (one per direction on bidirectional roads, or center
    // driving lane on one-way roads).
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

    let chosen_lanes: Vec<&PolyLine> = {
        let mut selected = Vec::new();
        let has_fwd = driving_indices
            .iter()
            .any(|&i| road.lane_specs_ltr[i].dir == crate::Direction::Forward);
        let has_bwd = driving_indices
            .iter()
            .any(|&i| road.lane_specs_ltr[i].dir == crate::Direction::Backward);
        if has_fwd && has_bwd {
            // Pick the two lanes closest to the road centerline.
            let mid = driving_indices.len() / 2;
            if mid > 0 {
                selected.push(&lane_centers[driving_indices[mid - 1]]);
            }
            selected.push(&lane_centers[driving_indices[mid]]);
        } else {
            selected.push(&lane_centers[driving_indices[driving_indices.len() / 2]]);
        }
        selected
    };

    let first_idx = out.len();
    let gauge = kind.default_gauge_meters();
    let half_gauge = gauge / 2.0;

    match opts.lod {
        RailwayLod::Low => {
            let mut polys = Vec::new();
            for lane_pl in chosen_lanes {
                let pl = maybe_simplify(lane_pl, opts.simplify_tolerance_meters);
                if let Some(ring) = polyline_ribbon_ring(&pl, 0.45, gps) {
                    polys.push(vec![ring]);
                }
            }
            push_polygons(out, polys, "rail low", opts.batch_multi_polygons);
        }
        RailwayLod::Medium | RailwayLod::High => {
            let rail_w = rail_head_width(kind, opts.lod);
            let mut groove_polys = Vec::new();
            let mut rail_polys = Vec::new();
            for lane_pl in chosen_lanes {
                let pl = maybe_simplify(lane_pl, opts.simplify_tolerance_meters);
                for side in [-1.0, 1.0] {
                    if opts.draw_tram_grooves {
                        if let Some(g_pl) = safe_shift(&pl, side * (half_gauge - 0.03).max(0.05)) {
                            if let Some(ring) = polyline_ribbon_ring(&g_pl, rail_w + 0.14, gps) {
                                groove_polys.push(vec![ring]);
                            }
                        }
                    }
                    if let Some(r_pl) = safe_shift(&pl, side * half_gauge) {
                        if let Some(ring) = polyline_ribbon_ring(&r_pl, rail_w, gps) {
                            rail_polys.push(vec![ring]);
                        }
                    }
                }
            }
            if opts.draw_tram_grooves {
                push_polygons(out, groove_polys, "tram groove", opts.batch_multi_polygons);
            }
            push_polygons(out, rail_polys, "rail", opts.batch_multi_polygons);
        }
    }

    let lod_str = opts.lod.as_str();
    let kind_str = kind.as_str();
    for f in &mut out[first_idx..] {
        f.set_property("railway_kind", kind_str);
        f.set_property("road", road.id.0);
        f.set_property("layer", road.layer);
        f.set_property("lod", lod_str);
        f.set_property("gauge", gauge);
        f.set_property("embedded", true);
    }
}

fn should_draw_sleepers(info: &RailwayInfo) -> bool {
    if info.kind == RailwayKind::Monorail {
        return false;
    }
    if info.embedded {
        return false;
    }
    !matches!(info.surface, RailwaySurface::Paved | RailwaySurface::Grass)
}

fn rail_head_width(kind: RailwayKind, lod: RailwayLod) -> f64 {
    let base = match kind {
        RailwayKind::Tram => 0.10,
        RailwayKind::LightRail => 0.12,
        RailwayKind::Rail | RailwayKind::Preserved => 0.14,
        RailwayKind::Subway => 0.13,
        RailwayKind::NarrowGauge | RailwayKind::Funicular => 0.11,
        RailwayKind::Miniature => 0.06,
        RailwayKind::Monorail => 0.85,
    };
    match lod {
        RailwayLod::Medium => base * 1.35,
        _ => base,
    }
}

fn sleeper_dimensions(info: &RailwayInfo, opts: &RailwayRenderOptions) -> (f64, f64, f64) {
    let base_spacing = match info.kind {
        RailwayKind::Rail | RailwayKind::Preserved => 0.65,
        RailwayKind::LightRail | RailwayKind::Subway => 0.75,
        RailwayKind::Tram => 0.80,
        RailwayKind::NarrowGauge | RailwayKind::Funicular => 0.65,
        RailwayKind::Miniature => 0.35,
        RailwayKind::Monorail => 1.0,
    };
    let spacing = if opts.sleeper_spacing_meters > 0.0 {
        opts.sleeper_spacing_meters
    } else if opts.lod == RailwayLod::Medium {
        base_spacing * 2.0
    } else {
        base_spacing
    };
    let overhang = match info.kind {
        RailwayKind::Rail | RailwayKind::Preserved => 1.0,
        RailwayKind::LightRail | RailwayKind::Subway => 0.80,
        RailwayKind::Miniature => 0.35,
        _ => 0.65,
    };
    let length = info.gauge_meters + overhang;
    let width = match (info.kind, opts.lod) {
        (RailwayKind::Miniature, _) => 0.10,
        (_, RailwayLod::Medium) => 0.28,
        (RailwayKind::Rail | RailwayKind::Preserved, _) => 0.24,
        _ => 0.20,
    };
    (spacing, length, width)
}

fn track_bed_width(info: &RailwayInfo, road: &Road, num_tracks: usize) -> f64 {
    if info.embedded {
        // Keep streetcar track bed compact around the rails.
        return info.gauge_meters + 0.55;
    }
    let single = info.kind.default_bed_width_meters();
    if num_tracks <= 1 {
        single.max(road.total_width().inner_meters().min(single + 0.5))
    } else {
        let track_spacing = (info.gauge_meters + 1.8).max(3.2);
        (num_tracks - 1) as f64 * track_spacing + single
    }
}

fn compute_track_centers(center: &PolyLine, info: &RailwayInfo) -> Vec<PolyLine> {
    let n = info.tracks.max(1) as usize;
    if n == 1 {
        return vec![center.clone()];
    }
    // Keep parallel tracks spaced realistically without over-widening tight curves.
    let spacing = (info.gauge_meters + 1.8).max(3.2);
    let total_span = (n - 1) as f64 * spacing;
    let mut tracks = Vec::with_capacity(n);
    for idx in 0..n {
        let offset = -total_span / 2.0 + idx as f64 * spacing;
        if offset.abs() < 1e-4 {
            tracks.push(center.clone());
        } else if let Some(pl) = safe_shift(center, offset) {
            tracks.push(pl);
        }
    }
    if tracks.is_empty() {
        tracks.push(center.clone());
    }
    tracks
}

fn maybe_simplify(pl: &PolyLine, tolerance: f64) -> PolyLine {
    if tolerance <= 0.0 || pl.points().len() <= 2 {
        return pl.clone();
    }
    let simplified = Pt2D::simplify_rdp(pl.points().clone(), tolerance);
    PolyLine::new(simplified).unwrap_or_else(|_| pl.clone())
}

fn safe_shift(pl: &PolyLine, offset_meters: f64) -> Option<PolyLine> {
    if offset_meters.abs() < 1e-5 {
        return Some(pl.clone());
    }
    let dist = Distance::meters(offset_meters.abs());
    let shifted = if offset_meters > 0.0 {
        pl.shift_right(dist)
    } else {
        pl.shift_left(dist)
    };
    if let Ok(ok) = shifted {
        return Some(ok);
    }
    // Retry once after gentle RDP simplification if tight micro-segments broke shifting.
    let simplified = Pt2D::simplify_rdp(pl.points().clone(), 0.35);
    if let Ok(clean) = PolyLine::new(simplified) {
        let retry = if offset_meters > 0.0 {
            clean.shift_right(dist)
        } else {
            clean.shift_left(dist)
        };
        if let Ok(ok) = retry {
            return Some(ok);
        }
    }
    None
}

/// Fast zero-triangulation rectangular ribbon ring around a polyline, converted directly to GPS.
/// Avoids `Polygon` earcut triangulation while producing clean mitered rail strips.
fn polyline_ribbon_ring(pl: &PolyLine, width_meters: f64, gps: &GPSBounds) -> Option<Vec<Vec<f64>>> {
    let half = Distance::meters(width_meters / 2.0);
    // Try exact shifted left/right edges first for clean mitered corners.
    if let (Ok(left), Ok(right)) = (pl.shift_left(half), pl.shift_right(half)) {
        let lpts = left.points();
        let rpts = right.points();
        let mut ring = Vec::with_capacity(lpts.len() + rpts.len() + 1);
        for pt in lpts {
            let ll = pt.to_gps(gps);
            ring.push(vec![ll.x(), ll.y()]);
        }
        for pt in rpts.iter().rev() {
            let ll = pt.to_gps(gps);
            ring.push(vec![ll.x(), ll.y()]);
        }
        if let Some(first) = ring.first().cloned() {
            ring.push(first);
        }
        if ring.len() >= 4 {
            return Some(ring);
        }
    }
    // Fallback to geom's polygonizer if shifting one side failed on a hairpin bend.
    let poly = pl.try_make_polygons(Distance::meters(width_meters)).ok()?;
    let pts = poly.get_outer_ring().points();
    if pts.len() < 4 {
        return None;
    }
    let mut ring = Vec::with_capacity(pts.len());
    for pt in pts {
        let ll = pt.to_gps(gps);
        ring.push(vec![ll.x(), ll.y()]);
    }
    Some(ring)
}

/// Generates oriented rectangular sleeper rings directly in GPS coordinates in a single O(V + S)
/// linear pass over polyline segments — avoiding both earcut triangulation and `PolyLine::step_along`'s
/// O(V * S) repeated segment scans and trigonometry.
fn append_sleeper_rings(
    track: &PolyLine,
    spacing: f64,
    length: f64,
    width: f64,
    gps: &GPSBounds,
    out_polys: &mut Vec<Vec<Vec<Vec<f64>>>>,
) {
    let total_len = track.length().inner_meters();
    if total_len < width * 1.5 || spacing <= 0.0 {
        return;
    }
    let end_margin = (spacing * 0.5).min(total_len * 0.25);
    let max_dist = total_len - end_margin;
    if end_margin >= max_dist {
        return;
    }

    let est_count = ((max_dist - end_margin) / spacing).ceil().max(0.0) as usize + 1;
    out_polys.reserve(est_count);

    let hl = length / 2.0;
    let hw = width / 2.0;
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
            // Along-track half-vector (tangent) and cross-track half-vector (normal).
            let tx = ux * hw;
            let ty = uy * hw;
            let nx = -uy * hl;
            let ny = ux * hl;

            while next_sleeper <= seg_end && next_sleeper < max_dist {
                let along = next_sleeper - dist_so_far;
                let cx = p0.x() + ux * along;
                let cy = p0.y() + uy * along;

                let c0 = Pt2D::new(cx - tx - nx, cy - ty - ny).to_gps(gps);
                let c1 = Pt2D::new(cx + tx - nx, cy + ty - ny).to_gps(gps);
                let c2 = Pt2D::new(cx + tx + nx, cy + ty + ny).to_gps(gps);
                let c3 = Pt2D::new(cx - tx + nx, cy - ty + ny).to_gps(gps);

                out_polys.push(vec![vec![
                    vec![c0.x(), c0.y()],
                    vec![c1.x(), c1.y()],
                    vec![c2.x(), c2.y()],
                    vec![c3.x(), c3.y()],
                    vec![c0.x(), c0.y()],
                ]]);
                next_sleeper += spacing;
            }
        }
        dist_so_far = seg_end;
        if next_sleeper >= max_dist {
            break;
        }
    }
}

fn push_polygons(
    out: &mut Vec<Feature>,
    polys: Vec<Vec<Vec<Vec<f64>>>>,
    kind: &'static str,
    batch_multi_polygons: bool,
) {
    if polys.is_empty() {
        return;
    }
    if batch_multi_polygons && polys.len() > 1 {
        let mut f = Feature::from(Geometry::new(GeoValue::MultiPolygon(polys)));
        f.set_property("type", kind);
        out.push(f);
    } else {
        for poly in polys {
            let mut f = Feature::from(Geometry::new(GeoValue::Polygon(poly)));
            f.set_property("type", kind);
            out.push(f);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{IntersectionControl, IntersectionKind, MapConfig, Road, StreetNetwork};
    use abstutil::Tags;
    use geom::{GPSBounds, LonLat, PolyLine, Pt2D};

    fn make_single_road_network(tags: Tags, length_m: f64) -> StreetNetwork {
        let mut streets = StreetNetwork::blank();
        let mut bounds = GPSBounds::new();
        bounds.update(LonLat::new(-122.34, 47.62));
        bounds.update(LonLat::new(-122.33, 47.63));
        streets.gps_bounds = bounds;

        let p0 = Pt2D::new(10.0, 10.0);
        let p1 = Pt2D::new(10.0 + length_m, 10.0);
        let i0 = streets.insert_intersection(
            Vec::new(),
            p0,
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let i1 = streets.insert_intersection(
            Vec::new(),
            p1,
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let id = streets.next_road_id();
        let pl = PolyLine::must_new(vec![p0, p1]);
        let road = Road::new(id, Vec::new(), i0, i1, pl, tags, &MapConfig::default());
        streets.insert_road(road);
        streets
    }

    #[test]
    fn test_lod_defaults_differ() {
        let low = RailwayRenderOptions::for_lod(RailwayLod::Low);
        let med = RailwayRenderOptions::for_lod(RailwayLod::Medium);
        let high = RailwayRenderOptions::for_lod(RailwayLod::High);

        assert!(!low.draw_sleepers);
        assert!(!low.draw_tram_grooves);
        assert!(!low.draw_electrification);
        assert!(low.simplify_tolerance_meters > med.simplify_tolerance_meters);

        assert!(med.draw_sleepers);
        assert!(!med.draw_tram_grooves);
        assert!(!med.draw_electrification);

        assert!(high.draw_sleepers);
        assert!(high.draw_tram_grooves);
        assert!(high.draw_electrification);
        assert_eq!(high.simplify_tolerance_meters, 0.0);
    }

    #[test]
    fn test_heavy_rail_lods_and_batching() {
        let mut tags = Tags::empty();
        tags.insert("railway", "rail");
        tags.insert("gauge", "1435");
        tags.insert("electrified", "rail");
        let streets = make_single_road_network(tags, 30.0);

        let low = streets
            .railway_features(&Filter::All, &RailwayRenderOptions::for_lod(RailwayLod::Low))
            .unwrap();
        let med = streets
            .railway_features(
                &Filter::All,
                &RailwayRenderOptions::for_lod(RailwayLod::Medium),
            )
            .unwrap();
        let high = streets
            .railway_features(
                &Filter::All,
                &RailwayRenderOptions::for_lod(RailwayLod::High),
            )
            .unwrap();

        let mut unbatched_opts = RailwayRenderOptions::for_lod(RailwayLod::High);
        unbatched_opts.batch_multi_polygons = false;
        let unbatched = streets
            .railway_features(&Filter::All, &unbatched_opts)
            .unwrap();

        // Low: ballast + rail low
        assert_eq!(low.len(), 2);
        // Medium: ballast + sleepers (batched) + rails (batched)
        assert_eq!(med.len(), 3);
        // High: ballast + sleepers (batched) + rails (batched) + third rail
        assert_eq!(high.len(), 4);
        // Unbatched emits one feature per sleeper -> far more features
        assert!(unbatched.len() > 30);
    }

    #[test]
    fn test_streetcar_embedded_grooves_and_flags() {
        let mut tags = Tags::empty();
        tags.insert("railway", "tram");
        tags.insert("embedded", "yes");
        tags.insert("gauge", "1435");
        let streets = make_single_road_network(tags, 25.0);

        let high = streets
            .railway_features(
                &Filter::All,
                &RailwayRenderOptions::for_lod(RailwayLod::High),
            )
            .unwrap();
        let types: Vec<_> = high
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        // Embedded streetcars draw grooves + rails (no sleepers, no bed by default).
        assert_eq!(types, vec!["tram groove", "rail"]);

        // Disabling trams yields zero features.
        let mut no_trams = RailwayRenderOptions::for_lod(RailwayLod::High);
        no_trams.include_trams = false;
        assert!(streets
            .railway_features(&Filter::All, &no_trams)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn test_tunnel_flag_and_embedded_on_highway() {
        let mut tunnel_tags = Tags::empty();
        tunnel_tags.insert("railway", "subway");
        tunnel_tags.insert("tunnel", "yes");
        let tunnel_net = make_single_road_network(tunnel_tags, 20.0);

        let mut opts = RailwayRenderOptions::for_lod(RailwayLod::High);
        assert!(tunnel_net
            .railway_features(&Filter::All, &opts)
            .unwrap()
            .is_empty());
        opts.include_tunnels = true;
        assert!(!tunnel_net
            .railway_features(&Filter::All, &opts)
            .unwrap()
            .is_empty());

        let mut road_tags = Tags::empty();
        road_tags.insert("highway", "secondary");
        road_tags.insert("lanes", "2");
        road_tags.insert("embedded_rails", "tram");
        let road_net = make_single_road_network(road_tags, 25.0);
        let mut road_opts = RailwayRenderOptions::for_lod(RailwayLod::High);
        assert!(road_net
            .railway_features(&Filter::All, &road_opts)
            .unwrap()
            .is_empty());
        road_opts.include_embedded_on_roads = true;
        assert_eq!(
            road_net
                .railway_features(&Filter::All, &road_opts)
                .unwrap()
                .len(),
            2
        );
    }
}
