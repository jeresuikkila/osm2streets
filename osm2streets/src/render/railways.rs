use std::borrow::Cow;

use anyhow::Result;
use geojson::Feature;
use geom::{Distance, GPSBounds, PolyLine, Pt2D};
use serde::{Deserialize, Serialize};

use super::railways_geojson::{push_flat_polygons, FlatPolygons, RailFeature};
use super::Filter;
use crate::railway::{RailwayElectrification, RailwayInfo, RailwayKind, RailwaySurface};
use crate::{Intersection, IntersectionKind, LaneType, Road, StreetNetwork};

/// Visual rendering style for railways and streetcars.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum RailwayStyle {
    /// Physical track appearance (ballast, sleepers, true-gauge rails, streetcar grooves, 3rd rail).
    Realistic,
    /// Classic map / topographic railway symbology (alternating checkered dashes or perpendicular
    /// cross-ticks, sleek streetcar lines, crisp tunnel dashes).
    Cartographic,
    /// Clean modern vector / transit map style (high-contrast halo + mode-colored track line,
    /// minimal clutter over city streets).
    TransitMap,
}

impl RailwayStyle {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Realistic => "realistic",
            Self::Cartographic => "cartographic",
            Self::TransitMap => "transit_map",
        }
    }
}

/// Pattern used when `RailwayRenderOptions::style` is `RailwayStyle::Cartographic`.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum CartographicPattern {
    /// Classic Swiss/Google/Apple checkered alternating dashes inside a dark rail casing.
    AlternatingDash,
    /// Classic OpenRailwayMap / topographic spine line with perpendicular cross-ticks.
    CrossTicks,
}

impl CartographicPattern {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AlternatingDash => "alternating_dash",
            Self::CrossTicks => "cross_ticks",
        }
    }
}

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
    /// Close-up 3D third-person world LOD: stepped Vignoles rail profile (foot + head), tie-plate
    /// fasteners, ballast shoulders, streetcar header aprons, switch frogs & check rails, bridge
    /// parapets, grade crossing signal posts, overhead catenary masts/wires, finer Bezier curves,
    /// and per-feature 3D extrusion elevations (`base_height_m`, `height_m`, `material`).
    CloseUp3D,
}

impl RailwayLod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::CloseUp3D => "closeup_3d",
        }
    }
}

/// Generator flags and LOD settings controlling railway and streetcar rendering.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct RailwayRenderOptions {
    pub style: RailwayStyle,
    pub cartographic_pattern: CartographicPattern,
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
    /// Lanes already covered by a separate `railway=*` way on the same layer are automatically
    /// deduplicated so tracks are never double-drawn.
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
    /// Render continuous curved rails, sleepers, and beds through intersections, seams, switches,
    /// and rail-road level crossings.
    pub draw_intersection_tracks: bool,
    /// Render flush crossing deck panels where ballasted/slab railways cross roads at grade.
    pub draw_level_crossing_decks: bool,
    /// Render buffer stop beams at non-map-edge railway termini (e.g. yard sidings).
    pub draw_buffer_stops: bool,

    /// Stamp physical 3D extrusion heights (`base_height_m`, `height_m`) and `material` tags onto
    /// every generated railway feature for 3D engines and MapLibre fill-extrusion layers.
    pub emit_3d_attributes: bool,
    /// Render outer sloped ballast embankment shoulders flanking ballasted tracks.
    pub draw_ballast_shoulders: bool,
    /// Render stepped Vignoles rail foot flanges (`"rail base"`) beneath the polished rail head.
    pub draw_rail_foot: bool,
    /// Render steel rail tie plates / Pandrol fastener clips at every sleeper-rail crossing.
    pub draw_fasteners: bool,
    /// Render flush granite/concrete header stone aprons flanking embedded streetcar tracks.
    pub draw_tram_aprons: bool,
    /// Render check/guard rails, manganese-steel switch frog noses, trackside point machines, and
    /// (at `CloseUp3D`) wayside color-light turnout signals at 3+ arm railway turnouts.
    pub draw_switch_details: bool,
    /// Render overhead catenary contact wires (5.45 m) and trackside masts/arms on electrified lines.
    pub draw_catenary: bool,
    /// Render raised concrete safety parapets along both edges of elevated railway bridges/viaducts.
    pub draw_bridge_parapets: bool,
    /// Render vertical signal / gate mast posts at rail-road grade crossings.
    pub draw_crossing_posts: bool,
    /// Render rail/tram boarding platforms (decks, tactile edges, 3D canopies, windscreens, fare
    /// kiosks) and stop/station markers.
    pub draw_platforms_and_stops: bool,
    /// Suppress interior bridge parapets, pilasters, and map bridge casings between adjacent
    /// same-layer parallel railway viaducts, and shift catenary masts onto exterior corridor edges.
    pub unify_parallel_corridors: bool,

    /// Batch repeated geometry per road (e.g. all sleepers on a road) into `MultiPolygon`
    /// features. Dramatically reduces feature count, JSON size, and rendering time.
    pub batch_multi_polygons: bool,
    /// Emit compact single-line GeoJSON instead of pretty-printed indented JSON.
    /// Dramatically reduces output size and serialization time (especially at High & CloseUp3D).
    pub compact_geojson: bool,
    /// Decimal places for rounding GPS coordinates (`7` ≈ 1.1 cm, `8` ≈ 1.1 mm, `0` = full f64).
    pub coordinate_precision_decimals: u8,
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
    /// Returns tuned generator defaults for the requested level of detail (`RailwayStyle::Realistic`).
    pub fn for_lod(lod: RailwayLod) -> Self {
        Self::for_style_and_lod(RailwayStyle::Realistic, lod)
    }

    /// Returns tuned generator defaults for a given visual style and level of detail.
    pub fn for_style_and_lod(style: RailwayStyle, lod: RailwayLod) -> Self {
        let mut opts = match lod {
            RailwayLod::Low => Self {
                style,
                cartographic_pattern: CartographicPattern::AlternatingDash,
                lod,
                include_trams: true,
                include_light_rail: true,
                include_heavy_rail: true,
                include_subways: true,
                include_other_railways: true,
                include_tunnels: false,
                include_embedded_on_roads: true,
                draw_track_bed: true,
                draw_embedded_track_bed: false,
                draw_sleepers: false,
                draw_rails: true,
                draw_tram_grooves: false,
                draw_electrification: false,
                draw_intersection_tracks: true,
                draw_level_crossing_decks: false,
                draw_buffer_stops: false,
                emit_3d_attributes: false,
                draw_ballast_shoulders: false,
                draw_rail_foot: false,
                draw_fasteners: false,
                draw_tram_aprons: false,
                draw_switch_details: false,
                draw_catenary: false,
                draw_bridge_parapets: false,
                draw_crossing_posts: false,
                draw_platforms_and_stops: true,
                unify_parallel_corridors: true,
                batch_multi_polygons: true,
                compact_geojson: true,
                coordinate_precision_decimals: 7,
                simplify_tolerance_meters: 0.35,
                sleeper_spacing_meters: 0.0,
            },
            RailwayLod::Medium => Self {
                style,
                cartographic_pattern: CartographicPattern::AlternatingDash,
                lod,
                include_trams: true,
                include_light_rail: true,
                include_heavy_rail: true,
                include_subways: true,
                include_other_railways: true,
                include_tunnels: false,
                include_embedded_on_roads: true,
                draw_track_bed: true,
                draw_embedded_track_bed: false,
                draw_sleepers: true,
                draw_rails: true,
                draw_tram_grooves: false,
                draw_electrification: false,
                draw_intersection_tracks: true,
                draw_level_crossing_decks: false,
                draw_buffer_stops: false,
                emit_3d_attributes: false,
                draw_ballast_shoulders: false,
                draw_rail_foot: false,
                draw_fasteners: false,
                draw_tram_aprons: false,
                draw_switch_details: false,
                draw_catenary: false,
                draw_bridge_parapets: false,
                draw_crossing_posts: false,
                draw_platforms_and_stops: true,
                unify_parallel_corridors: true,
                batch_multi_polygons: true,
                compact_geojson: true,
                coordinate_precision_decimals: 7,
                simplify_tolerance_meters: 0.15,
                sleeper_spacing_meters: 0.0,
            },
            RailwayLod::High => Self {
                style,
                cartographic_pattern: CartographicPattern::AlternatingDash,
                lod,
                include_trams: true,
                include_light_rail: true,
                include_heavy_rail: true,
                include_subways: true,
                include_other_railways: true,
                include_tunnels: false,
                include_embedded_on_roads: true,
                draw_track_bed: true,
                draw_embedded_track_bed: false,
                draw_sleepers: true,
                draw_rails: true,
                draw_tram_grooves: true,
                draw_electrification: true,
                draw_intersection_tracks: true,
                draw_level_crossing_decks: true,
                draw_buffer_stops: true,
                emit_3d_attributes: false,
                draw_ballast_shoulders: false,
                draw_rail_foot: false,
                draw_fasteners: false,
                draw_tram_aprons: false,
                draw_switch_details: false,
                draw_catenary: false,
                draw_bridge_parapets: false,
                draw_crossing_posts: false,
                draw_platforms_and_stops: true,
                unify_parallel_corridors: true,
                batch_multi_polygons: true,
                compact_geojson: true,
                coordinate_precision_decimals: 7,
                simplify_tolerance_meters: 0.0,
                sleeper_spacing_meters: 0.0,
            },
            RailwayLod::CloseUp3D => Self {
                style,
                cartographic_pattern: CartographicPattern::AlternatingDash,
                lod,
                include_trams: true,
                include_light_rail: true,
                include_heavy_rail: true,
                include_subways: true,
                include_other_railways: true,
                include_tunnels: false,
                include_embedded_on_roads: true,
                draw_track_bed: true,
                draw_embedded_track_bed: false,
                draw_sleepers: true,
                draw_rails: true,
                draw_tram_grooves: true,
                draw_electrification: true,
                draw_intersection_tracks: true,
                draw_level_crossing_decks: true,
                draw_buffer_stops: true,
                emit_3d_attributes: true,
                draw_ballast_shoulders: true,
                draw_rail_foot: true,
                draw_fasteners: true,
                draw_tram_aprons: true,
                draw_switch_details: true,
                draw_catenary: true,
                draw_bridge_parapets: true,
                draw_crossing_posts: true,
                draw_platforms_and_stops: true,
                unify_parallel_corridors: true,
                batch_multi_polygons: true,
                compact_geojson: true,
                coordinate_precision_decimals: 8,
                simplify_tolerance_meters: 0.0,
                sleeper_spacing_meters: 0.0,
            },
        };
        if style != RailwayStyle::Realistic {
            opts.draw_track_bed = false;
            opts.draw_sleepers = false;
            opts.draw_tram_grooves = false;
            opts.draw_electrification = false;
            opts.draw_level_crossing_decks = false;
            opts.draw_buffer_stops = false;
            opts.draw_ballast_shoulders = false;
            opts.draw_rail_foot = false;
            opts.draw_fasteners = false;
            opts.draw_tram_aprons = false;
            opts.draw_switch_details = false;
            opts.draw_catenary = false;
            opts.draw_bridge_parapets = false;
            opts.draw_crossing_posts = false;
        }
        opts
    }

    /// Convenience preset for close-up 3rd-person 3D world exploration (`RailwayLod::CloseUp3D`).
    pub fn world_3d() -> Self {
        Self::for_lod(RailwayLod::CloseUp3D)
    }

    /// Convenience preset for classic cartographic railway styling (alternating dashes).
    pub fn cartographic(lod: RailwayLod) -> Self {
        Self::for_style_and_lod(RailwayStyle::Cartographic, lod)
    }

    /// Convenience preset for classic topographic cross-tick railway styling.
    pub fn cartographic_ticks(lod: RailwayLod) -> Self {
        let mut opts = Self::for_style_and_lod(RailwayStyle::Cartographic, lod);
        opts.cartographic_pattern = CartographicPattern::CrossTicks;
        opts
    }

    /// Convenience preset for clean modern vector transit map styling.
    pub fn transit_map(lod: RailwayLod) -> Self {
        Self::for_style_and_lod(RailwayStyle::TransitMap, lod)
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

/// Precomputed affine map-space `(x, y)` -> GPS `(lon, lat)` projector.
///
/// `geom::GPSBounds::convert_back_xy` recomputes two Haversine geodesic distances
/// (`get_max_world_pt`) on every vertex call. Computing these scale factors once per render
/// eliminates tens of thousands of trig evaluations while remaining mathematically identical.
#[derive(Clone, Copy, Debug)]
pub(super) struct GpsProjector {
    min_lon: f64,
    max_lat: f64,
    lon_per_m: f64,
    lat_per_m: f64,
    /// `0.0` disables rounding; otherwise `10^decimals` (e.g. `1e7` ≈ 1.1 cm, `1e8` ≈ 1.1 mm).
    round_scale: f64,
    inv_round_scale: f64,
}

impl GpsProjector {
    pub(super) fn new(gps: &GPSBounds, precision_decimals: u8) -> Self {
        let max_pt = gps.get_max_world_pt();
        let width = max_pt.x();
        let height = max_pt.y();
        let lon_per_m = if width > 0.0 {
            (gps.max_lon - gps.min_lon) / width
        } else {
            0.0
        };
        let lat_per_m = if height > 0.0 {
            (gps.max_lat - gps.min_lat) / height
        } else {
            0.0
        };
        let (round_scale, inv_round_scale) = if precision_decimals == 0 {
            (0.0, 0.0)
        } else {
            let s = 10f64.powi(precision_decimals.min(10) as i32);
            (s, 1.0 / s)
        };
        Self {
            min_lon: gps.min_lon,
            max_lat: gps.max_lat,
            lon_per_m,
            lat_per_m,
            round_scale,
            inv_round_scale,
        }
    }

    #[inline(always)]
    pub(super) fn rounds(&self) -> bool {
        self.round_scale > 0.0
    }

    #[inline(always)]
    pub(super) fn project_xy_raw(&self, x: f64, y: f64) -> [f64; 2] {
        [self.min_lon + x * self.lon_per_m, self.max_lat - y * self.lat_per_m]
    }

    #[inline(always)]
    pub(super) fn delta_xy(&self, dx: f64, dy: f64) -> [f64; 2] {
        [dx * self.lon_per_m, -dy * self.lat_per_m]
    }

    #[inline(always)]
    pub(super) fn project_xy(&self, x: f64, y: f64) -> [f64; 2] {
        let mut lon = self.min_lon + x * self.lon_per_m;
        let mut lat = self.max_lat - y * self.lat_per_m;
        if self.round_scale > 0.0 {
            let slon = lon * self.round_scale;
            let slat = lat * self.round_scale;
            let rlon = if slon >= 0.0 {
                (slon + 0.5) as i64 as f64
            } else {
                (slon - 0.5) as i64 as f64
            };
            let rlat = if slat >= 0.0 {
                (slat + 0.5) as i64 as f64
            } else {
                (slat - 0.5) as i64 as f64
            };
            lon = rlon * self.inv_round_scale;
            lat = rlat * self.inv_round_scale;
        }
        [lon, lat]
    }
}

impl StreetNetwork {
    /// Generates GeoJSON for streetcars and all other railways according to `opts` (LOD & flags).
    ///
    /// When `opts.compact_geojson` is true (default), streams flat contiguous polygon buffers and
    /// typed metadata directly into compact GeoJSON with zero intermediate `geojson::Feature` or
    /// `serde_json::Map` allocations.
    pub fn to_railways_geojson(
        &self,
        filter: &Filter,
        opts: &RailwayRenderOptions,
    ) -> Result<String> {
        if opts.compact_geojson {
            // When compact fixed-precision formatting is active, `serialize_rail_features_compact`
            // already rounds every coordinate to `coordinate_precision_decimals` in one pass,
            // avoiding redundant intermediate float rounding and enabling pure-addition GPS steps.
            let proj_prec = if (1..=9).contains(&opts.coordinate_precision_decimals) {
                0
            } else {
                opts.coordinate_precision_decimals
            };
            let rail_features = self.build_rail_features(filter, opts, proj_prec);
            return super::railways_geojson::serialize_rail_features_compact(
                &rail_features,
                opts.coordinate_precision_decimals,
            );
        }
        let rail_features =
            self.build_rail_features(filter, opts, opts.coordinate_precision_decimals);
        let features: Vec<Feature> = rail_features
            .into_iter()
            .map(RailFeature::into_geojson_feature)
            .collect();
        let gj = geojson::GeoJson::from(geojson::FeatureCollection {
            bbox: None,
            features,
            foreign_members: None,
        });
        Ok(serde_json::to_string_pretty(&gj)?)
    }

    /// Feature-list renderer for streetcars and other railways, supporting styles, LODs, and flags.
    pub fn railway_features(
        &self,
        filter: &Filter,
        opts: &RailwayRenderOptions,
    ) -> Result<Vec<Feature>> {
        Ok(self
            .build_rail_features(filter, opts, opts.coordinate_precision_decimals)
            .into_iter()
            .map(RailFeature::into_geojson_feature)
            .collect())
    }

    fn build_rail_features(
        &self,
        filter: &Filter,
        opts: &RailwayRenderOptions,
        projector_precision: u8,
    ) -> Vec<RailFeature> {
        let mut features = Vec::new();
        let proj = GpsProjector::new(&self.gps_bounds, projector_precision);
        let gps = &proj;
        let is_map_style = opts.style != RailwayStyle::Realistic;

        let mut explicit_rails: Vec<ExplicitRailEntry<'_>> = Vec::new();
        let mut platform_roads: Vec<(&Road, &crate::railway::RailwayPlatformInfo)> = Vec::new();
        let mut platform_bboxes: Vec<PlatformBbox<'_>> = Vec::new();
        let mut embedded_candidates: Vec<(&Road, RailwayKind)> = Vec::new();

        for road in filter.roads(self) {
            if let Some(ref info) = road.railway {
                if !opts.allows_kind(info.kind) {
                    continue;
                }
                if info.is_tunnel && !opts.include_tunnels {
                    continue;
                }
                explicit_rails.push(ExplicitRailEntry::new(road, info));
            } else {
                if opts.draw_platforms_and_stops {
                    if let Some(ref plat) = road.railway_platform {
                        if opts.allows_kind(plat.kind) {
                            platform_roads.push((road, plat));
                            if opts.unify_parallel_corridors && opts.draw_catenary && !is_map_style {
                                platform_bboxes.push(PlatformBbox::new(road));
                            }
                        }
                    }
                }
                if opts.include_embedded_on_roads {
                    if let Some(kind) = road.embedded_rails {
                        if opts.allows_kind(kind) {
                            embedded_candidates.push((road, kind));
                        }
                    }
                }
            }
        }

        features.reserve(explicit_rails.len() * 8 + platform_roads.len() * 6 + 16);

        for entry in &explicit_rails {
            if is_map_style {
                super::railways_map_styles::render_map_style_road(
                    self,
                    entry.road,
                    entry.info,
                    &explicit_rails,
                    gps,
                    opts,
                    &mut features,
                );
            } else {
                render_railway_road(
                    self,
                    entry.road,
                    entry.info,
                    &explicit_rails,
                    &platform_bboxes,
                    gps,
                    opts,
                    &mut features,
                );
            }
        }

        for &(road, plat) in &platform_roads {
            super::railways_3d::render_railway_platform(road, plat, gps, opts, &mut features);
        }

        if !embedded_candidates.is_empty() {
            for (road, kind) in embedded_candidates {
                if has_nearby_explicit_railway(road, &explicit_rails) {
                    continue;
                }
                if is_map_style {
                    super::railways_map_styles::render_map_style_embedded_highway(
                        road,
                        kind,
                        gps,
                        opts,
                        &mut features,
                    );
                } else {
                    render_embedded_rails_on_highway(road, kind, gps, opts, &mut features);
                }
            }
        }

        if opts.draw_intersection_tracks || opts.draw_buffer_stops || opts.draw_platforms_and_stops
        {
            match filter {
                Filter::All => {
                    // Only visit intersections actually touched by an active railway or platform
                    // road — O(R_rail) instead of scanning every non-rail city intersection.
                    let mut inter_ids: Vec<crate::IntersectionID> =
                        Vec::with_capacity((explicit_rails.len() + platform_roads.len()) * 2);
                    for entry in &explicit_rails {
                        inter_ids.push(entry.road.src_i);
                        inter_ids.push(entry.road.dst_i);
                    }
                    for &(road, _) in &platform_roads {
                        inter_ids.push(road.src_i);
                        inter_ids.push(road.dst_i);
                    }
                    inter_ids.sort_unstable();
                    inter_ids.dedup();
                    for inter_id in inter_ids {
                        if let Some(intersection) = self.intersections.get(&inter_id) {
                            if is_map_style {
                                super::railways_map_styles::render_map_style_intersection(
                                    self,
                                    intersection,
                                    &explicit_rails,
                                    gps,
                                    opts,
                                    &mut features,
                                );
                            } else {
                                render_railway_intersection(
                                    self,
                                    intersection,
                                    gps,
                                    opts,
                                    &mut features,
                                );
                            }
                        }
                    }
                }
                Filter::Filtered(_, _) => {
                    for intersection in filter.intersections(self) {
                        if is_map_style {
                            super::railways_map_styles::render_map_style_intersection(
                                self,
                                intersection,
                                &explicit_rails,
                                gps,
                                opts,
                                &mut features,
                            );
                        } else {
                            render_railway_intersection(
                                self,
                                intersection,
                                gps,
                                opts,
                                &mut features,
                            );
                        }
                    }
                }
            }
        }

        if opts.draw_platforms_and_stops
            && !self.railway_stops.is_empty()
            && matches!(filter, Filter::All)
        {
            super::railways_3d::render_railway_stops(&self.railway_stops, gps, opts, &mut features);
        }

        features
    }
}

pub(super) struct ExplicitRailEntry<'a> {
    pub(super) road: &'a Road,
    pub(super) info: &'a RailwayInfo,
    pub(super) half_bed: f64,
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
}

impl<'a> ExplicitRailEntry<'a> {
    fn new(road: &'a Road, info: &'a RailwayInfo) -> Self {
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        for p in road.center_line.points() {
            min_x = min_x.min(p.x());
            min_y = min_y.min(p.y());
            max_x = max_x.max(p.x());
            max_y = max_y.max(p.y());
        }
        let n_tracks = info.tracks.max(1) as usize;
        let half_bed = track_bed_width(info, road, n_tracks) * 0.5;
        Self {
            road,
            info,
            half_bed,
            min_x,
            min_y,
            max_x,
            max_y,
        }
    }
}

struct PlatformBbox<'a> {
    road: &'a Road,
    half_width: f64,
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
}

impl<'a> PlatformBbox<'a> {
    fn new(road: &'a Road) -> Self {
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        for p in road.center_line.points() {
            min_x = min_x.min(p.x());
            min_y = min_y.min(p.y());
            max_x = max_x.max(p.x());
            max_y = max_y.max(p.y());
        }
        Self {
            road,
            half_width: road.half_width().inner_meters(),
            min_x,
            min_y,
            max_x,
            max_y,
        }
    }
}

/// Adjacency of same-layer parallel railway corridors on the negative (`-nx, -ny`) and positive
/// (`+nx, +ny`) normal sides of a track centerline, plus the lateral center-to-center distance
/// used to bridge interior viaduct deck seams seamlessly.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) struct ParallelSides {
    pub(super) neg: bool,
    pub(super) pos: bool,
    pub(super) neg_dist: f64,
    pub(super) pos_dist: f64,
}

impl ParallelSides {
    #[inline]
    pub(super) fn merge(self, other: Self) -> Self {
        let (neg, neg_dist) = match (self.neg, other.neg) {
            (true, true) => (true, self.neg_dist.min(other.neg_dist)),
            (true, false) => (true, self.neg_dist),
            (false, true) => (true, other.neg_dist),
            (false, false) => (false, 0.0),
        };
        let (pos, pos_dist) = match (self.pos, other.pos) {
            (true, true) => (true, self.pos_dist.min(other.pos_dist)),
            (true, false) => (true, self.pos_dist),
            (false, true) => (true, other.pos_dist),
            (false, false) => (false, 0.0),
        };
        Self {
            neg,
            pos,
            neg_dist,
            pos_dist,
        }
    }
}

/// Samples up to 3 `(point, unit_dir)` stations along `pl` at the given fractional positions,
/// stored on the stack with zero heap allocations.
fn sample_points_and_dirs_fracs(
    pl: &PolyLine,
    fracs: [f64; 3],
) -> ([(Pt2D, (f64, f64)); 3], usize) {
    let mut out = [(Pt2D::new(0.0, 0.0), (0.0, 0.0)); 3];
    let total_len = pl.length().inner_meters();
    if total_len < 1e-4 {
        return (out, 0);
    }
    let targets = [
        total_len * fracs[0],
        total_len * fracs[1],
        total_len * fracs[2],
    ];
    let mut count = 0usize;
    let mut dist = 0.0;
    for pair in pl.points().windows(2) {
        let (p0, p1) = (pair[0], pair[1]);
        let dx = p1.x() - p0.x();
        let dy = p1.y() - p0.y();
        let seg = dx.hypot(dy);
        if seg < 1e-6 {
            continue;
        }
        let inv = 1.0 / seg;
        let dir = (dx * inv, dy * inv);
        let seg_end = dist + seg;
        while count < 3 && targets[count] <= seg_end + 1e-6 {
            let f = ((targets[count] - dist) * inv).clamp(0.0, 1.0);
            out[count] = (Pt2D::new(p0.x() + dx * f, p0.y() + dy * f), dir);
            count += 1;
        }
        dist = seg_end;
        if count >= 3 {
            break;
        }
    }
    (out, count)
}

/// Detects adjacent same-layer parallel railway roads (and optionally boarding platforms) flanking
/// `center` on its `-1.0` (`neg`) and/or `+1.0` (`pos`) normal sides.
pub(super) fn detect_parallel_sides(
    center: &PolyLine,
    excluded_road_ids: &[crate::RoadID],
    layer: isize,
    self_half_bed: f64,
    bridge_only: bool,
    explicit_rails: &[ExplicitRailEntry<'_>],
) -> ParallelSides {
    detect_parallel_sides_with_platforms(
        center,
        excluded_road_ids,
        layer,
        self_half_bed,
        bridge_only,
        explicit_rails,
        &[],
    )
}

/// Detects adjacent same-layer boarding platforms only (zero cost when `platforms` is empty),
/// allowing callers that already scanned `explicit_rails` to reuse those results without
/// rescanning the rail network.
fn detect_platform_sides(
    center: &PolyLine,
    layer: isize,
    self_half_bed: f64,
    platforms: &[PlatformBbox<'_>],
) -> ParallelSides {
    if platforms.is_empty() {
        return ParallelSides::default();
    }
    detect_parallel_sides_with_platforms(center, &[], layer, self_half_bed, false, &[], platforms)
}

fn detect_parallel_sides_with_platforms(
    center: &PolyLine,
    excluded_road_ids: &[crate::RoadID],
    layer: isize,
    self_half_bed: f64,
    bridge_only: bool,
    explicit_rails: &[ExplicitRailEntry<'_>],
    platforms: &[PlatformBbox<'_>],
) -> ParallelSides {
    if explicit_rails.is_empty() && platforms.is_empty() {
        return ParallelSides::default();
    }
    let (samples, n_samples) = sample_points_and_dirs_fracs(center, [0.20, 0.50, 0.80]);
    if n_samples == 0 {
        return ParallelSides::default();
    }

    // Tight AABB of the 3 sample points rejects non-overlapping candidate roads in 4 scalar ops.
    let mut s_min_x = f64::INFINITY;
    let mut s_min_y = f64::INFINITY;
    let mut s_max_x = f64::NEG_INFINITY;
    let mut s_max_y = f64::NEG_INFINITY;
    for &(pt, _) in &samples[..n_samples] {
        s_min_x = s_min_x.min(pt.x());
        s_min_y = s_min_y.min(pt.y());
        s_max_x = s_max_x.max(pt.x());
        s_max_y = s_max_y.max(pt.y());
    }

    let mut neg_best = [f64::INFINITY; 3];
    let mut pos_best = [f64::INFINITY; 3];

    for other in explicit_rails {
        if excluded_road_ids.contains(&other.road.id) || other.info.embedded {
            continue;
        }
        if bridge_only {
            // Parallel tracks on the same elevated viaduct frequently differ by ±1 in OSM `layer`
            // tags when one span crosses an extra lower way.
            if !other.info.is_bridge || (other.road.layer - layer).abs() > 1 {
                continue;
            }
        } else if other.road.layer != layer {
            continue;
        }
        let max_lateral = self_half_bed + other.half_bed + 3.2;
        if s_max_x < other.min_x - max_lateral
            || s_min_x > other.max_x + max_lateral
            || s_max_y < other.min_y - max_lateral
            || s_min_y > other.max_y + max_lateral
        {
            continue;
        }
        let max_lateral_sq = max_lateral * max_lateral;

        for (si, &(pt, (ux, uy))) in samples[..n_samples].iter().enumerate() {
            if pt.x() < other.min_x - max_lateral
                || pt.x() > other.max_x + max_lateral
                || pt.y() < other.min_y - max_lateral
                || pt.y() > other.max_y + max_lateral
            {
                continue;
            }
            let nx = -uy;
            let ny = ux;
            for pair in other.road.center_line.points().windows(2) {
                let (a, b) = (pair[0], pair[1]);
                let abx = b.x() - a.x();
                let aby = b.y() - a.y();
                let len_sq = abx * abx + aby * aby;
                if len_sq < 1e-9 {
                    continue;
                }
                // Require parallel alignment: |dot| >= 0.85 (~31 deg), zero sqrt.
                let proj = ux * abx + uy * aby;
                if proj * proj < 0.7225 * len_sq {
                    continue;
                }
                let t = (((pt.x() - a.x()) * abx + (pt.y() - a.y()) * aby) / len_sq).clamp(0.0, 1.0);
                let dvx = (a.x() + t * abx) - pt.x();
                let dvy = (a.y() + t * aby) - pt.y();
                let dist_sq = dvx * dvx + dvy * dvy;
                if dist_sq > max_lateral_sq {
                    continue;
                }
                let along = dvx * ux + dvy * uy;
                let lat = dvx * nx + dvy * ny;
                // Must be abreast (not a collinear continuation ahead/behind) and laterally distinct.
                if along.abs() > 1.5 || lat.abs() < 0.45 {
                    continue;
                }
                let abs_lat = lat.abs();
                if lat < 0.0 {
                    if abs_lat < neg_best[si] {
                        neg_best[si] = abs_lat;
                    }
                } else if abs_lat < pos_best[si] {
                    pos_best[si] = abs_lat;
                }
            }
        }
    }

    // Also treat adjacent same-layer boarding platforms as occupied sides so catenary masts stay
    // clear of passenger decks.
    for plat in platforms {
        if plat.road.layer != layer {
            continue;
        }
        let max_lateral = self_half_bed + plat.half_width + 1.8;
        if s_max_x < plat.min_x - max_lateral
            || s_min_x > plat.max_x + max_lateral
            || s_max_y < plat.min_y - max_lateral
            || s_min_y > plat.max_y + max_lateral
        {
            continue;
        }
        let max_lateral_sq = max_lateral * max_lateral;
        for (si, &(pt, (ux, uy))) in samples[..n_samples].iter().enumerate() {
            if pt.x() < plat.min_x - max_lateral
                || pt.x() > plat.max_x + max_lateral
                || pt.y() < plat.min_y - max_lateral
                || pt.y() > plat.max_y + max_lateral
            {
                continue;
            }
            let nx = -uy;
            let ny = ux;
            for pair in plat.road.center_line.points().windows(2) {
                let (a, b) = (pair[0], pair[1]);
                let abx = b.x() - a.x();
                let aby = b.y() - a.y();
                let len_sq = abx * abx + aby * aby;
                if len_sq < 1e-9 {
                    continue;
                }
                let proj = ux * abx + uy * aby;
                if proj * proj < 0.7225 * len_sq {
                    continue;
                }
                let t = (((pt.x() - a.x()) * abx + (pt.y() - a.y()) * aby) / len_sq).clamp(0.0, 1.0);
                let dvx = (a.x() + t * abx) - pt.x();
                let dvy = (a.y() + t * aby) - pt.y();
                if dvx * dvx + dvy * dvy > max_lateral_sq {
                    continue;
                }
                let along = dvx * ux + dvy * uy;
                let lat = dvx * nx + dvy * ny;
                if along.abs() > 1.5 || lat.abs() < 0.45 {
                    continue;
                }
                let abs_lat = lat.abs();
                if lat < 0.0 {
                    if abs_lat < neg_best[si] {
                        neg_best[si] = abs_lat;
                    }
                } else if abs_lat < pos_best[si] {
                    pos_best[si] = abs_lat;
                }
            }
        }
    }

    let resolve_side = |best: [f64; 3]| -> (bool, f64) {
        let mut count = 0usize;
        let mut max_d = 0.0_f64;
        for &d in &best[..n_samples] {
            if d.is_finite() {
                count += 1;
                max_d = max_d.max(d);
            }
        }
        let mid_hit = n_samples >= 2 && best[1].is_finite();
        let matched = if n_samples < 3 {
            count >= 1
        } else {
            mid_hit || count >= 2
        };
        if matched {
            (true, max_d)
        } else {
            (false, 0.0)
        }
    };

    let (neg, neg_dist) = resolve_side(neg_best);
    let (pos, pos_dist) = resolve_side(pos_best);
    ParallelSides {
        neg,
        pos,
        neg_dist,
        pos_dist,
    }
}

/// Returns true if any explicit `railway=*` road on the same layer runs roughly parallel
/// (`|dot| >= 0.70`) within half the road's width (plus 2m margin) of `road` at its start, middle,
/// or end. Uses an O(1) AABB pre-filter before segment checks and avoids false positives where a
/// perpendicular tramway merely crosses the street.
fn has_nearby_explicit_railway(road: &Road, explicit_rails: &[ExplicitRailEntry<'_>]) -> bool {
    if explicit_rails.is_empty() {
        return false;
    }
    let (samples, n_samples) = sample_points_and_dirs_fracs(&road.center_line, [0.05, 0.50, 0.95]);
    if n_samples == 0 {
        return false;
    }
    let max_dist = road.half_width().inner_meters() + 2.0;
    let max_dist_sq = max_dist * max_dist;
    for rail in explicit_rails {
        if rail.road.layer != road.layer {
            continue;
        }
        for &(pt, (rx, ry)) in &samples[..n_samples] {
            if pt.x() < rail.min_x - max_dist
                || pt.x() > rail.max_x + max_dist
                || pt.y() < rail.min_y - max_dist
                || pt.y() > rail.max_y + max_dist
            {
                continue;
            }
            for pair in rail.road.center_line.points().windows(2) {
                let abx = pair[1].x() - pair[0].x();
                let aby = pair[1].y() - pair[0].y();
                let len_sq = abx * abx + aby * aby;
                if len_sq < 1e-9 {
                    continue;
                }
                // Check parallel alignment: |dot(road_dir, seg_dir)| >= 0.70 (~45 deg)
                // Equivalently: (rx*abx + ry*aby)^2 >= 0.49 * len_sq (zero sqrt!).
                let proj = rx * abx + ry * aby;
                if proj * proj < 0.49 * len_sq {
                    continue;
                }
                if point_to_segment_dist_sq(pt, pair[0], pair[1]) <= max_dist_sq {
                    return true;
                }
            }
        }
    }
    false
}

fn point_to_segment_dist_sq(p: Pt2D, a: Pt2D, b: Pt2D) -> f64 {
    let abx = b.x() - a.x();
    let aby = b.y() - a.y();
    let len_sq = abx * abx + aby * aby;
    let t = if len_sq < 1e-9 {
        0.0
    } else {
        (((p.x() - a.x()) * abx + (p.y() - a.y()) * aby) / len_sq).clamp(0.0, 1.0)
    };
    let dx = p.x() - (a.x() + t * abx);
    let dy = p.y() - (a.y() + t * aby);
    dx * dx + dy * dy
}

#[allow(clippy::too_many_arguments)]
fn render_railway_road(
    streets: &StreetNetwork,
    road: &Road,
    info: &RailwayInfo,
    explicit_rails: &[ExplicitRailEntry<'_>],
    platforms: &[PlatformBbox<'_>],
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
    if center.length() < Distance::meters(0.05) {
        return;
    }

    let first_idx = out.len();

    // Parallel track centerlines (usually 1, or N when OSM tags `tracks=N` on a single way).
    let track_centers = compute_track_centers(&center, info);
    let Some(center_spine) = RibbonSpine::from_polyline(&center) else {
        return;
    };
    let track_spines: Vec<Option<RibbonSpine>> = if track_centers.len() == 1 {
        vec![Some(center_spine.clone())]
    } else {
        track_centers.iter().map(RibbonSpine::from_polyline).collect()
    };

    // 1. Track bed (ballast shoulders + ballast / paved streetcar bed / grass / concrete slab / bridge deck).
    let bed_width = track_bed_width(info, road, track_centers.len());
    let half_bed = bed_width * 0.5;
    let bridge_sides = if opts.unify_parallel_corridors && info.is_bridge && !info.embedded {
        detect_parallel_sides(&center, &[road.id], road.layer, half_bed, true, explicit_rails)
    } else {
        ParallelSides::default()
    };
    let should_draw_bed = opts.draw_track_bed && (!info.embedded || opts.draw_embedded_track_bed);
    let computed_rail_sides = if opts.unify_parallel_corridors
        && !info.is_bridge
        && !info.embedded
        && opts.lod != RailwayLod::Low
        && should_draw_bed
        && matches!(
            info.surface,
            RailwaySurface::Ballast | RailwaySurface::ConcreteSlab
        ) {
        Some(detect_parallel_sides(
            &center,
            &[road.id],
            road.layer,
            half_bed,
            false,
            explicit_rails,
        ))
    } else {
        None
    };
    let parallel_bed_sides = computed_rail_sides.unwrap_or_default();
    // Only fuse adjacent double-track formations (<= bed_width + 1.4 m center-to-center) so wide
    // street medians and island boarding platforms remain cleanly open.
    let max_bed_fuse = bed_width + 1.4;
    let fuse_bed_neg = parallel_bed_sides.neg && parallel_bed_sides.neg_dist <= max_bed_fuse;
    let fuse_bed_pos = parallel_bed_sides.pos && parallel_bed_sides.pos_dist <= max_bed_fuse;

    if should_draw_bed {
        if opts.draw_ballast_shoulders && info.surface == RailwaySurface::Ballast {
            let sh_left = if fuse_bed_neg {
                (parallel_bed_sides.neg_dist * 0.5 + 0.12).clamp(half_bed, half_bed + 0.9)
            } else {
                half_bed + 0.675
            };
            let sh_right = if fuse_bed_pos {
                (parallel_bed_sides.pos_dist * 0.5 + 0.12).clamp(half_bed, half_bed + 0.9)
            } else {
                half_bed + 0.675
            };
            let mut sh_polys = FlatPolygons::new();
            center_spine.append_offset_ring(
                (sh_right - sh_left) * 0.5,
                sh_left + sh_right,
                gps,
                &mut sh_polys,
            );
            if !sh_polys.is_empty() {
                out.push(RailFeature::new("rail ballast shoulder", sh_polys));
            }
        }
        let bed_type = surface_bed_type(info.surface);
        if info.is_bridge && !info.embedded && (bridge_sides.neg || bridge_sides.pos) {
            // Seamlessly extend the shared interior side(s) of a parallel viaduct deck so adjacent
            // spans merge into a single continuous viaduct slab with zero gap between tracks.
            let left_ext = if bridge_sides.neg {
                (bridge_sides.neg_dist * 0.5 + 0.15).clamp(half_bed, half_bed + 2.5)
            } else {
                half_bed
            };
            let right_ext = if bridge_sides.pos {
                (bridge_sides.pos_dist * 0.5 + 0.15).clamp(half_bed, half_bed + 2.5)
            } else {
                half_bed
            };
            let mut deck_polys = FlatPolygons::new();
            center_spine.append_offset_ring(
                (right_ext - left_ext) * 0.5,
                left_ext + right_ext,
                gps,
                &mut deck_polys,
            );
            if !deck_polys.is_empty() {
                out.push(RailFeature::new(bed_type, deck_polys));
            }
        } else if fuse_bed_neg || fuse_bed_pos {
            let left_ext = if fuse_bed_neg {
                (parallel_bed_sides.neg_dist * 0.5 + 0.12).clamp(half_bed, half_bed + 0.9)
            } else {
                half_bed
            };
            let right_ext = if fuse_bed_pos {
                (parallel_bed_sides.pos_dist * 0.5 + 0.12).clamp(half_bed, half_bed + 0.9)
            } else {
                half_bed
            };
            let mut bed_polys = FlatPolygons::new();
            center_spine.append_offset_ring(
                (right_ext - left_ext) * 0.5,
                left_ext + right_ext,
                gps,
                &mut bed_polys,
            );
            if !bed_polys.is_empty() {
                out.push(RailFeature::new(bed_type, bed_polys));
            }
        } else if let Some(polys) = center_spine.centered_flat(bed_width, gps) {
            out.push(RailFeature::new(bed_type, polys));
        }
        if info.surface == RailwaySurface::Grass
            && matches!(opts.lod, RailwayLod::High | RailwayLod::CloseUp3D)
        {
            super::railways_3d::append_grass_borders(&center_spine, bed_width, gps, opts, out);
        }
    }

    if opts.draw_bridge_parapets && info.is_bridge && !info.embedded {
        super::railways_3d::append_bridge_parapets(
            &center,
            &center_spine,
            bed_width,
            bridge_sides,
            gps,
            opts,
            out,
        );
    }

    // 2. Sleepers / ties (plus single-pass rail tie-plate fasteners when enabled).
    if opts.draw_sleepers && should_draw_sleepers(info) {
        let (spacing, length, width) = sleeper_dimensions(info, opts);
        let sleeper_type = match (info.kind, info.surface) {
            (RailwayKind::LightRail | RailwayKind::Subway, _)
            | (_, RailwaySurface::ConcreteSlab) => "rail sleeper concrete",
            _ => "rail sleeper",
        };

        let mut sleeper_polys = FlatPolygons::new();
        let mut fastener_polys = FlatPolygons::new();
        if opts.draw_fasteners {
            let half_gauge = info.gauge_meters / 2.0;
            for track in &track_centers {
                super::railways_3d::append_sleeper_and_fastener_rings(
                    track,
                    spacing,
                    length,
                    width,
                    half_gauge,
                    gps,
                    &mut sleeper_polys,
                    Some(&mut fastener_polys),
                );
            }
        } else {
            for track in &track_centers {
                append_sleeper_rings(track, spacing, length, width, gps, &mut sleeper_polys);
            }
        }
        push_flat_polygons(out, sleeper_polys, sleeper_type, opts.batch_multi_polygons);
        if opts.draw_fasteners {
            push_flat_polygons(
                out,
                fastener_polys,
                "rail fastener",
                opts.batch_multi_polygons,
            );
        }
    }

    // 3. Running rails (plus streetcar aprons/grooves, stepped Vignoles foot, and electrification).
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
                let mut rail_polys = FlatPolygons::new();
                for spine in track_spines.iter().flatten() {
                    spine.append_centered_ring(low_width, gps, &mut rail_polys);
                }
                push_flat_polygons(out, rail_polys, "rail low", opts.batch_multi_polygons);
            }
            RailwayLod::Medium | RailwayLod::High | RailwayLod::CloseUp3D => {
                if info.kind == RailwayKind::Monorail {
                    let mut beam_polys = FlatPolygons::new();
                    for spine in track_spines.iter().flatten() {
                        spine.append_centered_ring(info.gauge_meters, gps, &mut beam_polys);
                    }
                    push_flat_polygons(out, beam_polys, "monorail beam", opts.batch_multi_polygons);
                } else {
                    let rail_w = rail_head_width(info.kind, opts.lod);
                    let half_gauge = info.gauge_meters / 2.0;

                    // Flush stone/concrete header aprons flanking embedded streetcar tracks.
                    if opts.draw_tram_aprons && info.embedded {
                        super::railways_3d::append_tram_aprons(
                            &track_spines,
                            half_gauge,
                            rail_w,
                            gps,
                            opts,
                            out,
                        );
                    }

                    // Streetcar / embedded flangeway grooves underneath steel rails.
                    if opts.draw_tram_grooves && info.embedded {
                        let groove_w = rail_w + 0.14;
                        let groove_off = (half_gauge - 0.03).max(0.05);
                        let mut groove_polys = FlatPolygons::new();
                        for spine in track_spines.iter().flatten() {
                            for side in [-1.0, 1.0] {
                                spine.append_offset_ring(
                                    side * groove_off,
                                    groove_w,
                                    gps,
                                    &mut groove_polys,
                                );
                            }
                        }
                        push_flat_polygons(
                            out,
                            groove_polys,
                            "tram groove",
                            opts.batch_multi_polygons,
                        );
                    }

                    // Stepped Vignoles rail foot flange + polished steel running rail heads.
                    let draw_foot = opts.draw_rail_foot && !info.embedded;
                    let foot_w = rail_w + 0.10;
                    let mut rail_base_polys = FlatPolygons::new();
                    let mut rail_polys = FlatPolygons::new();
                    for spine in track_spines.iter().flatten() {
                        for side in [-1.0, 1.0] {
                            let off = side * half_gauge;
                            if draw_foot {
                                spine.append_offset_ring(off, foot_w, gps, &mut rail_base_polys);
                            }
                            spine.append_offset_ring(off, rail_w, gps, &mut rail_polys);
                        }
                    }
                    if draw_foot {
                        push_flat_polygons(
                            out,
                            rail_base_polys,
                            "rail base",
                            opts.batch_multi_polygons,
                        );
                    }
                    push_flat_polygons(out, rail_polys, "rail", opts.batch_multi_polygons);

                    // Electrification conductor rails (3rd / 4th rail) & funicular cable.
                    if opts.draw_electrification {
                        if info.kind == RailwayKind::Funicular {
                            let mut cable_polys = FlatPolygons::new();
                            for spine in track_spines.iter().flatten() {
                                spine.append_centered_ring(0.08, gps, &mut cable_polys);
                            }
                            push_flat_polygons(
                                out,
                                cable_polys,
                                "funicular cable",
                                opts.batch_multi_polygons,
                            );
                        }
                        match info.electrification {
                            Some(RailwayElectrification::ThirdRail) => {
                                let off = half_gauge + 0.40;
                                if opts.lod == RailwayLod::CloseUp3D {
                                    super::railways_3d::append_third_rail_insulators(
                                        &track_centers,
                                        off,
                                        false,
                                        gps,
                                        opts,
                                        out,
                                    );
                                }
                                let mut third_polys = FlatPolygons::new();
                                for spine in track_spines.iter().flatten() {
                                    spine.append_offset_ring(off, 0.12, gps, &mut third_polys);
                                }
                                push_flat_polygons(
                                    out,
                                    third_polys,
                                    "third rail",
                                    opts.batch_multi_polygons,
                                );
                            }
                            Some(RailwayElectrification::FourthRail) => {
                                let off = half_gauge + 0.40;
                                if opts.lod == RailwayLod::CloseUp3D {
                                    super::railways_3d::append_third_rail_insulators(
                                        &track_centers,
                                        off,
                                        true,
                                        gps,
                                        opts,
                                        out,
                                    );
                                }
                                let mut third_polys = FlatPolygons::new();
                                for spine in track_spines.iter().flatten() {
                                    spine.append_offset_ring(off, 0.12, gps, &mut third_polys);
                                    spine.append_centered_ring(0.10, gps, &mut third_polys);
                                }
                                push_flat_polygons(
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

    // 4. Overhead catenary contact wire + exterior trackside masts / multi-track portal gantries.
    if opts.draw_catenary && super::railways_3d::has_overhead_catenary(info) {
        let corridor_sides = if opts.unify_parallel_corridors && !info.embedded {
            if let Some(rail_sides) = computed_rail_sides {
                rail_sides.merge(detect_platform_sides(&center, road.layer, half_bed, platforms))
            } else {
                detect_parallel_sides_with_platforms(
                    &center,
                    &[road.id],
                    road.layer,
                    half_bed,
                    false,
                    explicit_rails,
                    platforms,
                )
            }
        } else {
            ParallelSides::default()
        };
        super::railways_3d::append_catenary_features(
            &center,
            &track_centers,
            &track_spines,
            bed_width,
            info,
            corridor_sides,
            gps,
            opts,
            out,
        );
    }

    // Stamp consistent metadata on every feature emitted for this railway road.
    let lod_str = opts.lod.as_str();
    let kind_str = info.kind.as_str();
    for f in &mut out[first_idx..] {
        f.railway_kind = kind_str;
        f.road_id = Some(road.id.0);
        f.layer = Some(road.layer);
        f.lod = lod_str;
        f.gauge = Some(info.gauge_meters);
        f.embedded = info.embedded;
        f.tunnel = info.is_tunnel;
    }
    if opts.emit_3d_attributes {
        super::railways_3d::stamp_3d_attributes(&mut out[first_idx..], info.embedded);
    }
}

/// Renders flush streetcar/tram rails on regular streets tagged `embedded_rails=*`.
fn render_embedded_rails_on_highway(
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
        // On bidirectional roads, pick the two innermost traffic lanes straddling the direction
        // boundary (handles asymmetric lane counts like 4+2 without putting both tracks on one side).
        if let Some(pair) = driving_indices
            .windows(2)
            .find(|w| road.lane_specs_ltr[w[0]].dir != road.lane_specs_ltr[w[1]].dir)
        {
            selected.push(&lane_centers[pair[0]]);
            selected.push(&lane_centers[pair[1]]);
        } else {
            selected.push(&lane_centers[driving_indices[driving_indices.len() / 2]]);
        }
        selected
    };

    let first_idx = out.len();
    let gauge = kind.default_gauge_meters();
    let half_gauge = gauge / 2.0;

    let lane_spines: Vec<Option<RibbonSpine>> = chosen_lanes
        .iter()
        .map(|lane_pl| {
            let pl = maybe_simplify(lane_pl, opts.simplify_tolerance_meters);
            RibbonSpine::from_polyline(&pl)
        })
        .collect();

    match opts.lod {
        RailwayLod::Low => {
            let mut polys = FlatPolygons::new();
            for spine in lane_spines.iter().flatten() {
                spine.append_centered_ring(0.45, gps, &mut polys);
            }
            push_flat_polygons(out, polys, "rail low", opts.batch_multi_polygons);
        }
        RailwayLod::Medium | RailwayLod::High | RailwayLod::CloseUp3D => {
            let rail_w = rail_head_width(kind, opts.lod);

            if opts.draw_tram_aprons {
                super::railways_3d::append_tram_aprons(
                    &lane_spines,
                    half_gauge,
                    rail_w,
                    gps,
                    opts,
                    out,
                );
            }

            let mut groove_polys = FlatPolygons::new();
            let mut rail_polys = FlatPolygons::new();
            let mut wire_polys = FlatPolygons::new();
            let draw_wire =
                opts.draw_catenary && matches!(kind, RailwayKind::Tram | RailwayKind::LightRail);

            for spine in lane_spines.iter().flatten() {
                for side in [-1.0, 1.0] {
                    if opts.draw_tram_grooves {
                        spine.append_offset_ring(
                            side * (half_gauge - 0.03).max(0.05),
                            rail_w + 0.14,
                            gps,
                            &mut groove_polys,
                        );
                    }
                    spine.append_offset_ring(side * half_gauge, rail_w, gps, &mut rail_polys);
                }
                if draw_wire {
                    spine.append_centered_ring(0.055, gps, &mut wire_polys);
                }
            }
            if opts.draw_tram_grooves {
                push_flat_polygons(out, groove_polys, "tram groove", opts.batch_multi_polygons);
            }
            push_flat_polygons(out, rail_polys, "rail", opts.batch_multi_polygons);
            if draw_wire {
                push_flat_polygons(out, wire_polys, "catenary wire", opts.batch_multi_polygons);
                if opts.lod == RailwayLod::CloseUp3D {
                    let span_w = road.total_width().inner_meters().max(6.8);
                    super::railways_3d::append_embedded_catenary_spans(
                        &road.center_line,
                        span_w,
                        gps,
                        opts,
                        out,
                    );
                }
            }
        }
    }

    let lod_str = opts.lod.as_str();
    let kind_str = kind.as_str();
    for f in &mut out[first_idx..] {
        f.railway_kind = kind_str;
        f.road_id = Some(road.id.0);
        f.layer = Some(road.layer);
        f.lod = lod_str;
        f.gauge = Some(gauge);
        f.embedded = true;
    }
    if opts.emit_3d_attributes {
        super::railways_3d::stamp_3d_attributes(&mut out[first_idx..], true);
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
        RailwayLod::CloseUp3D => base * 0.90,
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

pub(super) fn track_bed_width(info: &RailwayInfo, road: &Road, num_tracks: usize) -> f64 {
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

pub(super) fn compute_track_centers(center: &PolyLine, info: &RailwayInfo) -> Vec<PolyLine> {
    let n = info.tracks.max(1) as usize;
    if n == 1 {
        return vec![center.clone()];
    }
    // Keep parallel tracks spaced realistically without over-widening tight curves.
    let spacing = (info.gauge_meters + 1.8).max(3.2);
    let total_span = (n - 1) as f64 * spacing;
    let Some(spine) = RibbonSpine::from_polyline(center) else {
        return vec![center.clone()];
    };
    let mut tracks = Vec::with_capacity(n);
    for idx in 0..n {
        let offset = -total_span / 2.0 + idx as f64 * spacing;
        if offset.abs() < 1e-4 {
            tracks.push(center.clone());
        } else if let Some(pl) = spine.offset_polyline(offset) {
            tracks.push(pl);
        }
    }
    if tracks.is_empty() {
        tracks.push(center.clone());
    }
    tracks
}

pub(super) fn maybe_simplify<'a>(pl: &'a PolyLine, tolerance: f64) -> Cow<'a, PolyLine> {
    if tolerance <= 0.0 || pl.points().len() <= 2 {
        return Cow::Borrowed(pl);
    }
    let simplified = Pt2D::simplify_rdp(pl.points().clone(), tolerance);
    match PolyLine::new(simplified) {
        Ok(new_pl) => Cow::Owned(new_pl),
        Err(_) => Cow::Borrowed(pl),
    }
}

/// Precomputed polyline centerline with deduplicated vertices and clamped miter normals.
/// Computing the spine once per track lets all parallel strips (ballast, shoulders, parapets,
/// aprons, grooves, rail feet, rail heads, 3rd rail, catenary wire, map halos) emit directly in
/// GPS coordinates without repeating `hypot`/`sqrt` or allocating temporary normal buffers.
#[derive(Clone)]
pub(super) struct RibbonSpine {
    clean_pts: Vec<Pt2D>,
    miters: Vec<(f64, f64)>,
}

impl RibbonSpine {
    pub(super) fn from_polyline(pl: &PolyLine) -> Option<Self> {
        let pts = pl.points();
        if pts.len() < 2 {
            return None;
        }
        let mut seg_normals: Vec<(f64, f64)> = Vec::with_capacity(pts.len() - 1);
        let mut clean_pts: Vec<Pt2D> = Vec::with_capacity(pts.len());
        clean_pts.push(pts[0]);
        for &p in &pts[1..] {
            let prev = *clean_pts.last().unwrap();
            let dx = p.x() - prev.x();
            let dy = p.y() - prev.y();
            let len = dx.hypot(dy);
            if len > 1e-5 {
                seg_normals.push((-dy / len, dx / len));
                clean_pts.push(p);
            }
        }
        let n = clean_pts.len();
        if n < 2 || seg_normals.is_empty() {
            return None;
        }

        let mut miters: Vec<(f64, f64)> = Vec::with_capacity(n);
        miters.push(seg_normals[0]);
        for i in 1..(n - 1) {
            let n0 = seg_normals[i - 1];
            let n1 = seg_normals[i];
            let dot = n0.0 * n1.0 + n0.1 * n1.1;
            let bx = n0.0 + n1.0;
            let by = n0.1 + n1.1;
            let b_sq = bx * bx + by * by;
            if b_sq < 1e-6 {
                miters.push(n1);
            } else {
                // Exact miter vector is (n0 + n1) / (1 + dot); clamp length to <= 2.0 to prevent spikes.
                let denom = (1.0 + dot).max(0.5 * b_sq.sqrt());
                miters.push((bx / denom, by / denom));
            }
        }
        miters.push(*seg_normals.last().unwrap());

        Some(Self { clean_pts, miters })
    }

    /// Produces an offset parallel `PolyLine` in O(V) using the precomputed clamped miter normals,
    /// avoiding `geom::PolyLine::shift_left/right` allocations and tight-curve failures.
    pub(super) fn offset_polyline(&self, offset_meters: f64) -> Option<PolyLine> {
        let n = self.clean_pts.len();
        if n < 2 {
            return None;
        }
        let mut pts = Vec::with_capacity(n);
        for i in 0..n {
            let p = self.clean_pts[i];
            let (mx, my) = self.miters[i];
            let q = Pt2D::new(p.x() + mx * offset_meters, p.y() + my * offset_meters);
            if pts
                .last()
                .map_or(true, |prev: &Pt2D| prev.dist_to(q).inner_meters() > 1e-4)
            {
                pts.push(q);
            }
        }
        if pts.len() >= 2 {
            PolyLine::new(pts).ok()
        } else {
            None
        }
    }

    pub(super) fn append_offset_ring(
        &self,
        offset_meters: f64,
        width_meters: f64,
        gps: &GpsProjector,
        out: &mut FlatPolygons,
    ) {
        if width_meters <= 0.0 || self.clean_pts.len() < 2 {
            return;
        }
        let n = self.clean_pts.len();
        let d_left = offset_meters - width_meters * 0.5;
        let d_right = offset_meters + width_meters * 0.5;

        let start = out.coords.len();
        out.coords.reserve(n * 2 + 1);
        for i in 0..n {
            let p = self.clean_pts[i];
            let (mx, my) = self.miters[i];
            out.coords
                .push(gps.project_xy(p.x() + mx * d_left, p.y() + my * d_left));
        }
        for i in (0..n).rev() {
            let p = self.clean_pts[i];
            let (mx, my) = self.miters[i];
            out.coords
                .push(gps.project_xy(p.x() + mx * d_right, p.y() + my * d_right));
        }
        if out.coords.len() > start {
            let first = out.coords[start];
            out.coords.push(first);
        }
        out.finish_ring(start);
    }

    #[inline]
    pub(super) fn append_centered_ring(
        &self,
        width_meters: f64,
        gps: &GpsProjector,
        out: &mut FlatPolygons,
    ) {
        self.append_offset_ring(0.0, width_meters, gps, out);
    }

    pub(super) fn centered_flat(
        &self,
        width_meters: f64,
        gps: &GpsProjector,
    ) -> Option<FlatPolygons> {
        let mut out = FlatPolygons::new();
        self.append_centered_ring(width_meters, gps, &mut out);
        if out.is_empty() {
            None
        } else {
            Some(out)
        }
    }
}

/// Fast zero-triangulation rectangular ribbon centered on a polyline, stored in a flat buffer.
pub(super) fn polyline_ribbon_flat(
    pl: &PolyLine,
    width_meters: f64,
    gps: &GpsProjector,
) -> Option<FlatPolygons> {
    RibbonSpine::from_polyline(pl)?.centered_flat(width_meters, gps)
}

/// Generates oriented rectangular sleeper rings directly in GPS coordinates in a single O(V + S)
/// linear pass over polyline segments — avoiding both earcut triangulation and per-sleeper heap
/// allocations.
pub(super) fn append_sleeper_rings(
    track: &PolyLine,
    spacing: f64,
    length: f64,
    width: f64,
    gps: &GpsProjector,
    out_polys: &mut FlatPolygons,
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
    out_polys.reserve_rects(est_count);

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

            if !gps.rounds() {
                let along0 = next_sleeper - dist_so_far;
                let [mut c_lon, mut c_lat] =
                    gps.project_xy_raw(p0.x() + ux * along0, p0.y() + uy * along0);
                let [step_lon, step_lat] = gps.delta_xy(ux * spacing, uy * spacing);
                let s0 = gps.delta_xy(-tx - nx, -ty - ny);
                let s1 = gps.delta_xy(tx - nx, ty - ny);
                let s2 = gps.delta_xy(tx + nx, ty + ny);
                let s3 = gps.delta_xy(-tx + nx, -ty + ny);

                while next_sleeper <= seg_end && next_sleeper < max_dist {
                    out_polys.push_rect(
                        [c_lon + s0[0], c_lat + s0[1]],
                        [c_lon + s1[0], c_lat + s1[1]],
                        [c_lon + s2[0], c_lat + s2[1]],
                        [c_lon + s3[0], c_lat + s3[1]],
                    );
                    c_lon += step_lon;
                    c_lat += step_lat;
                    next_sleeper += spacing;
                }
            } else {
                while next_sleeper <= seg_end && next_sleeper < max_dist {
                    let along = next_sleeper - dist_so_far;
                    let cx = p0.x() + ux * along;
                    let cy = p0.y() + uy * along;

                    let c0 = gps.project_xy(cx - tx - nx, cy - ty - ny);
                    let c1 = gps.project_xy(cx + tx - nx, cy + ty - ny);
                    let c2 = gps.project_xy(cx + tx + nx, cy + ty + ny);
                    let c3 = gps.project_xy(cx - tx + nx, cy - ty + ny);

                    out_polys.push_rect(c0, c1, c2, c3);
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

/// One railway road's end touching an intersection, with per-track endpoints ordered left-to-right
/// as seen looking INTO the intersection.
pub(super) struct RailArm<'a> {
    pub(super) road_id: crate::RoadID,
    pub(super) info: &'a RailwayInfo,
    pub(super) layer: isize,
    /// `(endpoint, incoming_unit_dir)` for each parallel track, ordered L->R looking into `i`.
    pub(super) tracks: Vec<(Pt2D, (f64, f64))>,
}

impl<'a> RailArm<'a> {
    /// Extracts per-track endpoints and incoming unit directions in O(tracks) directly from the
    /// road's endpoint segment, avoiding full-polyline shifting on multi-track corridors.
    pub(super) fn from_road(
        road: &'a Road,
        info: &'a RailwayInfo,
        intersection_id: crate::IntersectionID,
    ) -> Option<Self> {
        let at_end = road.dst_i == intersection_id;
        let line = if at_end {
            road.center_line.last_line()
        } else {
            road.center_line.first_line().reversed()
        };
        let dx = line.pt2().x() - line.pt1().x();
        let dy = line.pt2().y() - line.pt1().y();
        let len = dx.hypot(dy);
        if len < 1e-6 {
            return None;
        }
        let ux = dx / len;
        let uy = dy / len;
        let end_pt = line.pt2();

        let n = info.tracks.max(1) as usize;
        let mut tracks = Vec::with_capacity(n);
        if n == 1 {
            tracks.push((end_pt, (ux, uy)));
        } else {
            // Right-hand normal looking INTO the intersection: (-uy, ux).
            // Offsets from -total_span/2 to +total_span/2 are already ordered L->R looking into `i`.
            let nx = -uy;
            let ny = ux;
            let spacing = (info.gauge_meters + 1.8).max(3.2);
            let total_span = (n - 1) as f64 * spacing;
            for idx in 0..n {
                let offset = -total_span / 2.0 + idx as f64 * spacing;
                let pt = Pt2D::new(end_pt.x() + nx * offset, end_pt.y() + ny * offset);
                tracks.push((pt, (ux, uy)));
            }
        }
        Some(Self {
            road_id: road.id,
            info,
            layer: road.layer,
            tracks,
        })
    }

    fn center_pt(&self) -> Pt2D {
        let mid = self.tracks.len() / 2;
        self.tracks[mid].0
    }

    fn center_dir(&self) -> (f64, f64) {
        let mid = self.tracks.len() / 2;
        self.tracks[mid].1
    }
}

/// Projects `intersection.polygon`'s outer vertices along `(ux, uy)` from `pt` to find the exact
/// forward distance to the clipped map boundary.
fn map_edge_stub_length(intersection: &Intersection, pt: Pt2D, ux: f64, uy: f64) -> f64 {
    let mut max_proj: f64 = 0.0;
    for v in intersection.polygon.get_outer_ring().points() {
        let proj = (v.x() - pt.x()) * ux + (v.y() - pt.y()) * uy;
        if proj > max_proj {
            max_proj = proj;
        }
    }
    max_proj.min(25.0)
}

/// Collinearly extends a railway road's centerline through single-road `IntersectionKind::MapEdge`
/// boundary caps so track bed, sleepers, rails, grooves, and catenary run seamlessly to the map
/// edge with zero extra intersection features.
pub(super) fn extend_center_for_map_edges<'a>(
    streets: &StreetNetwork,
    road: &Road,
    center: Cow<'a, PolyLine>,
) -> Cow<'a, PolyLine> {
    if center.points().len() < 2 {
        return center;
    }
    let src_i = &streets.intersections[&road.src_i];
    let dst_i = &streets.intersections[&road.dst_i];
    let src_edge = src_i.kind == IntersectionKind::MapEdge && src_i.roads.len() == 1;
    let dst_edge = dst_i.kind == IntersectionKind::MapEdge && dst_i.roads.len() == 1;
    if !src_edge && !dst_edge {
        return center;
    }

    let mut pts = center.points().clone();
    let mut changed = false;

    if src_edge {
        let dx = pts[0].x() - pts[1].x();
        let dy = pts[0].y() - pts[1].y();
        let len = dx.hypot(dy);
        if len > 1e-6 {
            let (ux, uy) = (dx / len, dy / len);
            let ext = map_edge_stub_length(src_i, pts[0], ux, uy);
            if ext > 0.05 {
                pts[0] = Pt2D::new(pts[0].x() + ux * ext, pts[0].y() + uy * ext);
                changed = true;
            }
        }
    }

    if dst_edge {
        let last = pts.len() - 1;
        let dx = pts[last].x() - pts[last - 1].x();
        let dy = pts[last].y() - pts[last - 1].y();
        let len = dx.hypot(dy);
        if len > 1e-6 {
            let (ux, uy) = (dx / len, dy / len);
            let ext = map_edge_stub_length(dst_i, pts[last], ux, uy);
            if ext > 0.05 {
                pts[last] = Pt2D::new(pts[last].x() + ux * ext, pts[last].y() + uy * ext);
                changed = true;
            }
        }
    }

    if !changed {
        return center;
    }
    match PolyLine::new(pts) {
        Ok(new_pl) => Cow::Owned(new_pl),
        Err(_) => center,
    }
}

fn push_intersection_polygon_ring(
    intersection: &Intersection,
    bed_type: &'static str,
    gps: &GpsProjector,
    out: &mut Vec<RailFeature>,
) {
    let pts = intersection.polygon.get_outer_ring().points();
    if pts.len() >= 4 {
        let coords: Vec<[f64; 2]> = pts.iter().map(|p| gps.project_xy(p.x(), p.y())).collect();
        if let Some(polys) = FlatPolygons::from_single_ring(coords) {
            out.push(RailFeature::new(bed_type, polys));
        }
    }
}

fn render_railway_intersection(
    streets: &StreetNetwork,
    intersection: &Intersection,
    gps: &GpsProjector,
    opts: &RailwayRenderOptions,
    out: &mut Vec<RailFeature>,
) {
    // Fast zero-allocation exit for non-railway & non-platform intersections (95%+ of a typical city).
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

    if arms.is_empty() {
        return;
    }

    let first_idx = out.len();
    let primary_info = arms[0].info;
    let primary_layer = arms.iter().map(|a| a.layer).max().unwrap_or(0);

    // Single-arm pure railway intersections: MapEdge caps are already covered seamlessly by
    // `extend_center_for_map_edges` inside `render_railway_road` (zero extra features); physical
    // dead-end termini emit terminus bed + braced buffer stop.
    if arms.len() == 1 && !has_non_rail {
        if intersection.kind != IntersectionKind::MapEdge
            && opts.draw_buffer_stops
            && !primary_info.embedded
            && primary_info.kind != RailwayKind::Monorail
        {
            if opts.draw_track_bed {
                let bed_type = surface_bed_type(primary_info.surface);
                push_intersection_polygon_ring(intersection, bed_type, gps, out);
            }
            super::railways_3d::append_buffer_stops(&arms[0], gps, opts, out);
            stamp_intersection_props(
                &mut out[first_idx..],
                intersection.id.0,
                primary_info,
                primary_layer,
                opts.lod,
            );
            if opts.emit_3d_attributes {
                super::railways_3d::stamp_3d_attributes(
                    &mut out[first_idx..],
                    primary_info.embedded,
                );
            }
        }
        return;
    }

    if !opts.draw_intersection_tracks || arms.len() < 2 {
        return;
    }

    let is_pure_rail = !has_non_rail;
    let is_switch = arms.len() >= 3;

    // On pure railway intersections (switches, seams, crossovers), fill the intersection polygon
    // with the matching track bed so no black asphalt blob breaks the rail corridor.
    if is_pure_rail && opts.draw_track_bed && (!primary_info.embedded || opts.draw_embedded_track_bed)
    {
        let bed_type = surface_bed_type(primary_info.surface);
        push_intersection_polygon_ring(intersection, bed_type, gps, out);
    }

    let pairs = pair_railway_arms(&arms);
    if pairs.is_empty() {
        stamp_intersection_props(
            &mut out[first_idx..],
            intersection.id.0,
            primary_info,
            primary_layer,
            opts.lod,
        );
        if opts.emit_3d_attributes {
            super::railways_3d::stamp_3d_attributes(
                &mut out[first_idx..],
                primary_info.embedded,
            );
        }
        return;
    }

    let mut crossing_deck_polys = FlatPolygons::new();
    let mut crossing_tactile_polys = FlatPolygons::new();
    let mut sleeper_polys = FlatPolygons::new();
    let mut fastener_polys = FlatPolygons::new();
    let mut apron_polys = FlatPolygons::new();
    let mut groove_polys = FlatPolygons::new();
    let mut rail_base_polys = FlatPolygons::new();
    let mut rail_polys = FlatPolygons::new();
    let mut guard_polys = FlatPolygons::new();
    let mut frog_polys = FlatPolygons::new();
    let mut switch_box_polys = FlatPolygons::new();
    let mut switch_rod_polys = FlatPolygons::new();
    let mut rail_low_polys = FlatPolygons::new();
    let mut beam_polys = FlatPolygons::new();
    let mut third_rail_polys = FlatPolygons::new();
    let mut cable_polys = FlatPolygons::new();
    let mut wire_polys = FlatPolygons::new();
    let mut messenger_polys = FlatPolygons::new();
    let mut portal_pier_polys = FlatPolygons::new();
    let mut portal_lintel_polys = FlatPolygons::new();

    let need_switch_details = opts.draw_switch_details
        && is_switch
        && is_pure_rail
        && !primary_info.embedded
        && primary_info.kind != RailwayKind::Monorail;
    let mut switch_curves: Vec<PolyLine> = Vec::new();

    for (ia, ib) in pairs {
        let a = &arms[ia];
        let b = &arms[ib];
        let info = a.info;

        let track_pairs = match_arm_tracks(a, b);
        for ((pa, da), (pb, db)) in track_pairs {
            let d = pa.dist_to(pb).inner_meters();
            if d < 0.05 || d > 80.0 {
                continue;
            }
            // Outgoing tangent at `b` is opposite to `b`'s incoming tangent.
            let out_dir = (-db.0, -db.1);
            let Some(curve) = build_connector_polyline(pa, da, pb, out_dir, opts.lod) else {
                continue;
            };
            let Some(curve_spine) = RibbonSpine::from_polyline(&curve) else {
                continue;
            };

            // Rail-road or pedestrian level crossing deck panel (flush concrete/timber flangeway pad).
            if has_non_rail
                && opts.draw_level_crossing_decks
                && !info.embedded
                && info.kind != RailwayKind::Monorail
            {
                let deck_w = info.gauge_meters + 0.90;
                curve_spine.append_centered_ring(deck_w, gps, &mut crossing_deck_polys);
                // On pedestrian crossings, add safety-yellow tactile warning strips along both
                // outer edges of the crossing deck.
                if !has_driveable_road {
                    let tactile_w = 0.24;
                    let tactile_off = deck_w * 0.5 - tactile_w * 0.55;
                    for side in [-1.0, 1.0] {
                        curve_spine.append_offset_ring(
                            side * tactile_off,
                            tactile_w,
                            gps,
                            &mut crossing_tactile_polys,
                        );
                    }
                }
            }

            // Sleepers (+ single-pass fasteners) through pure railway seams & switches.
            if is_pure_rail && opts.draw_sleepers && should_draw_sleepers(info) {
                let (spacing, length, width) = sleeper_dimensions(info, opts);
                // Slightly sparser inside switches to keep overlapping turnouts visually crisp.
                let eff_spacing = if is_switch { spacing * 1.25 } else { spacing };
                if opts.draw_fasteners {
                    super::railways_3d::append_sleeper_and_fastener_rings(
                        &curve,
                        eff_spacing,
                        length,
                        width,
                        info.gauge_meters / 2.0,
                        gps,
                        &mut sleeper_polys,
                        Some(&mut fastener_polys),
                    );
                } else {
                    append_sleeper_rings(
                        &curve,
                        eff_spacing,
                        length,
                        width,
                        gps,
                        &mut sleeper_polys,
                    );
                }
            }

            if opts.draw_catenary && super::railways_3d::has_overhead_catenary(info) {
                curve_spine.append_centered_ring(0.055, gps, &mut wire_polys);
                if !info.embedded {
                    curve_spine.append_centered_ring(0.038, gps, &mut messenger_polys);
                }
            }

            if !opts.draw_rails {
                continue;
            }

            match opts.lod {
                RailwayLod::Low => {
                    let low_width = match info.kind {
                        RailwayKind::Tram => 0.50,
                        RailwayKind::Miniature => 0.35,
                        RailwayKind::Monorail => 0.85,
                        RailwayKind::Rail | RailwayKind::Preserved => 0.75,
                        _ => 0.65,
                    };
                    curve_spine.append_centered_ring(low_width, gps, &mut rail_low_polys);
                }
                RailwayLod::Medium | RailwayLod::High | RailwayLod::CloseUp3D => {
                    if info.kind == RailwayKind::Monorail {
                        curve_spine.append_centered_ring(info.gauge_meters, gps, &mut beam_polys);
                    } else {
                        let rail_w = rail_head_width(info.kind, opts.lod);
                        let half_gauge = info.gauge_meters / 2.0;

                        // Embedded streetcar header aprons through intersections.
                        if opts.draw_tram_aprons && info.embedded {
                            let apron_w = 0.24;
                            let apron_off = half_gauge + rail_w * 0.5 + apron_w * 0.5 + 0.04;
                            for side in [-1.0, 1.0] {
                                curve_spine.append_offset_ring(
                                    side * apron_off,
                                    apron_w,
                                    gps,
                                    &mut apron_polys,
                                );
                            }
                        }

                        // Flangeway grooves on embedded streetcars OR where any rail crosses a road.
                        if opts.draw_tram_grooves && (info.embedded || has_non_rail) {
                            let groove_w = rail_w + 0.14;
                            let groove_off = (half_gauge - 0.03).max(0.05);
                            for side in [-1.0, 1.0] {
                                curve_spine.append_offset_ring(
                                    side * groove_off,
                                    groove_w,
                                    gps,
                                    &mut groove_polys,
                                );
                            }
                        }

                        // Stepped Vignoles rail foot (open track / switches) + dual steel running rails.
                        let draw_foot = opts.draw_rail_foot && !info.embedded && is_pure_rail;
                        let foot_w = rail_w + 0.10;
                        for side in [-1.0, 1.0] {
                            let off = side * half_gauge;
                            if draw_foot {
                                curve_spine.append_offset_ring(
                                    off,
                                    foot_w,
                                    gps,
                                    &mut rail_base_polys,
                                );
                            }
                            curve_spine.append_offset_ring(off, rail_w, gps, &mut rail_polys);
                        }

                        // Conductor rails / funicular cable through pure railway seams (gapped cleanly
                        // at switches/turnouts and level crossings just like real railways).
                        if opts.draw_electrification && is_pure_rail && !is_switch {
                            if info.kind == RailwayKind::Funicular {
                                curve_spine.append_centered_ring(0.08, gps, &mut cable_polys);
                            }
                            match info.electrification {
                                Some(RailwayElectrification::ThirdRail) => {
                                    curve_spine.append_offset_ring(
                                        half_gauge + 0.40,
                                        0.12,
                                        gps,
                                        &mut third_rail_polys,
                                    );
                                }
                                Some(RailwayElectrification::FourthRail) => {
                                    curve_spine.append_offset_ring(
                                        half_gauge + 0.40,
                                        0.12,
                                        gps,
                                        &mut third_rail_polys,
                                    );
                                    curve_spine.append_centered_ring(
                                        0.10,
                                        gps,
                                        &mut third_rail_polys,
                                    );
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }

            if need_switch_details {
                switch_curves.push(curve);
            }
        }
    }

    if need_switch_details && !switch_curves.is_empty() {
        let rail_w = rail_head_width(primary_info.kind, opts.lod);
        super::railways_3d::append_switch_details(
            &switch_curves,
            primary_info.gauge_meters / 2.0,
            rail_w,
            gps,
            &mut guard_polys,
            &mut frog_polys,
            &mut switch_box_polys,
            &mut switch_rod_polys,
        );
    }

    if opts.include_tunnels && opts.lod == RailwayLod::CloseUp3D && is_pure_rail {
        super::railways_3d::append_tunnel_portals(
            &arms,
            gps,
            &mut portal_pier_polys,
            &mut portal_lintel_polys,
        );
    }

    let sleeper_type = match (primary_info.kind, primary_info.surface) {
        (RailwayKind::LightRail | RailwayKind::Subway, _)
        | (_, RailwaySurface::ConcreteSlab) => "rail sleeper concrete",
        _ => "rail sleeper",
    };

    push_flat_polygons(
        out,
        crossing_deck_polys,
        "rail crossing deck",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        crossing_tactile_polys,
        "rail crossing tactile",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(out, sleeper_polys, sleeper_type, opts.batch_multi_polygons);
    push_flat_polygons(
        out,
        fastener_polys,
        "rail fastener",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(out, apron_polys, "tram apron", opts.batch_multi_polygons);
    push_flat_polygons(out, groove_polys, "tram groove", opts.batch_multi_polygons);
    push_flat_polygons(out, beam_polys, "monorail beam", opts.batch_multi_polygons);
    push_flat_polygons(out, rail_low_polys, "rail low", opts.batch_multi_polygons);
    push_flat_polygons(
        out,
        rail_base_polys,
        "rail base",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(out, rail_polys, "rail", opts.batch_multi_polygons);
    push_flat_polygons(out, guard_polys, "rail guard", opts.batch_multi_polygons);
    push_flat_polygons(
        out,
        frog_polys,
        "rail switch frog",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        switch_rod_polys,
        "rail switch rod",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        switch_box_polys,
        "rail switch box",
        opts.batch_multi_polygons,
    );
    if need_switch_details
        && !switch_curves.is_empty()
        && opts.lod == RailwayLod::CloseUp3D
        && !primary_info.is_tunnel
    {
        super::railways_3d::append_switch_signal(
            &switch_curves,
            primary_info.gauge_meters / 2.0,
            gps,
            opts,
            out,
        );
    }
    push_flat_polygons(
        out,
        third_rail_polys,
        "third rail",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        cable_polys,
        "funicular cable",
        opts.batch_multi_polygons,
    );
    if opts.draw_crossing_posts && !primary_info.embedded {
        if has_driveable_road {
            super::railways_3d::append_crossing_posts(&arms, gps, opts, out);
        } else if has_non_rail && opts.lod == RailwayLod::CloseUp3D {
            super::railways_3d::append_pedestrian_crossing_bollards(&arms, gps, opts, out);
        }
    }
    push_flat_polygons(
        out,
        portal_pier_polys,
        "rail tunnel portal pier",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(
        out,
        portal_lintel_polys,
        "rail tunnel portal lintel",
        opts.batch_multi_polygons,
    );
    push_flat_polygons(out, wire_polys, "catenary wire", opts.batch_multi_polygons);
    push_flat_polygons(
        out,
        messenger_polys,
        "catenary messenger",
        opts.batch_multi_polygons,
    );

    stamp_intersection_props(
        &mut out[first_idx..],
        intersection.id.0,
        primary_info,
        primary_layer,
        opts.lod,
    );
    if opts.emit_3d_attributes {
        super::railways_3d::stamp_3d_attributes(&mut out[first_idx..], primary_info.embedded);
    }
}

fn surface_bed_type(surface: RailwaySurface) -> &'static str {
    match surface {
        RailwaySurface::Ballast => "rail ballast",
        RailwaySurface::Paved => "rail bed paved",
        RailwaySurface::Grass => "rail bed grass",
        RailwaySurface::ConcreteSlab => "rail bed concrete",
        RailwaySurface::BridgeDeck => "rail bridge deck",
    }
}

pub(super) fn stamp_intersection_props(
    features: &mut [RailFeature],
    intersection_id: usize,
    info: &RailwayInfo,
    layer: isize,
    lod: RailwayLod,
) {
    let lod_str = lod.as_str();
    let kind_str = info.kind.as_str();
    for f in features {
        f.railway_kind = kind_str;
        f.intersection_id = Some(intersection_id);
        f.layer = Some(layer);
        f.lod = lod_str;
        f.gauge = Some(info.gauge_meters);
        f.embedded = info.embedded;
        f.tunnel = info.is_tunnel;
    }
}

/// Determines which pairs of railway arms at an intersection should be connected by tracks.
pub(super) fn pair_railway_arms(arms: &[RailArm<'_>]) -> Vec<(usize, usize)> {
    if arms.len() == 2 {
        // Allow ±1 layer difference on 2-arm seams so ground tracks connecting onto bridges/viaducts
        // or tunnel portals stay continuous without a gap at the abutment.
        if (arms[0].layer - arms[1].layer).abs() <= 1 && arms[0].info.kind == arms[1].info.kind {
            return vec![(0, 1)];
        }
        return Vec::new();
    }

    // Check for a clean 4-way diamond crossing (two nearly straight opposite pairs).
    if arms.len() == 4 {
        let mut straight_pairs = Vec::new();
        let mut used = [false; 4];
        for i in 0..4 {
            if used[i] {
                continue;
            }
            for j in (i + 1)..4 {
                if used[j]
                    || arms[i].layer != arms[j].layer
                    || arms[i].info.kind != arms[j].info.kind
                {
                    continue;
                }
                let di = arms[i].center_dir();
                let dj = arms[j].center_dir();
                let dot = di.0 * (-dj.0) + di.1 * (-dj.1);
                if dot > 0.88 {
                    straight_pairs.push((i, j));
                    used[i] = true;
                    used[j] = true;
                    break;
                }
            }
        }
        if straight_pairs.len() == 2 {
            return straight_pairs;
        }
    }

    // General case (switches/turnouts, crossovers, wyes, multi-track merges):
    // Connect every compatible pair where a train can smoothly flow in along `a` and out along `b`.
    let mut pairs = Vec::new();
    for i in 0..arms.len() {
        for j in (i + 1)..arms.len() {
            if arms[i].layer != arms[j].layer || arms[i].info.kind != arms[j].info.kind {
                continue;
            }
            let pa = arms[i].center_pt();
            let pb = arms[j].center_pt();
            let da = arms[i].center_dir();
            let db = arms[j].center_dir();
            // Outgoing tangent at `b` is `-db`.
            let turn_cos = da.0 * (-db.0) + da.1 * (-db.1);
            // Reject sharp hairpins / two diverging branches leaving the same side of a switch.
            if turn_cos < -0.15 {
                continue;
            }
            let cx = pb.x() - pa.x();
            let cy = pb.y() - pa.y();
            let clen = cx.hypot(cy);
            if clen < 0.05 {
                continue;
            }
            let (ux, uy) = (cx / clen, cy / clen);
            let align_a = da.0 * ux + da.1 * uy;
            let align_b = (-db.0) * ux + (-db.1) * uy;
            if align_a > 0.2 && align_b > 0.2 {
                pairs.push((i, j));
            }
        }
    }
    pairs
}

/// Pairs parallel tracks between two connected railway arms (handles single-track, equal multi-track,
/// and transitions such as `tracks=4` meeting `tracks=1`).
pub(super) fn match_arm_tracks(
    a: &RailArm<'_>,
    b: &RailArm<'_>,
) -> Vec<((Pt2D, (f64, f64)), (Pt2D, (f64, f64)))> {
    let na = a.tracks.len();
    let nb = b.tracks.len();
    if na == nb {
        // `a.tracks` is L->R entering `i`; `b.tracks.rev()` is L->R exiting `i`.
        return a
            .tracks
            .iter()
            .copied()
            .zip(b.tracks.iter().rev().copied())
            .collect();
    }
    // Unequal track counts: connect each track of the wider arm to the closest track on the other.
    let mut out = Vec::with_capacity(na.max(nb));
    if na > nb {
        for &ta in &a.tracks {
            let best_b = b
                .tracks
                .iter()
                .copied()
                .min_by(|x, y| {
                    ta.0.dist_to(x.0)
                        .inner_meters()
                        .total_cmp(&ta.0.dist_to(y.0).inner_meters())
                })
                .unwrap();
            out.push((ta, best_b));
        }
    } else {
        for &tb in &b.tracks {
            let best_a = a
                .tracks
                .iter()
                .copied()
                .min_by(|x, y| {
                    tb.0.dist_to(x.0)
                        .inner_meters()
                        .total_cmp(&tb.0.dist_to(y.0).inner_meters())
                })
                .unwrap();
            out.push((best_a, tb));
        }
    }
    out
}

/// Builds a smooth cubic Bezier polyline connecting `p0` (leaving with unit tangent `t0`) to `p1`
/// (arriving with unit tangent `t1`), with LOD-adaptive subdivision and a 2-point fast path for
/// straight tracks.
pub(super) fn build_connector_polyline(
    p0: Pt2D,
    t0: (f64, f64),
    p1: Pt2D,
    t1: (f64, f64),
    lod: RailwayLod,
) -> Option<PolyLine> {
    let dx = p1.x() - p0.x();
    let dy = p1.y() - p0.y();
    let dist = dx.hypot(dy);
    if dist < 0.05 {
        return None;
    }
    let ux = dx / dist;
    let uy = dy / dist;
    let align0 = t0.0 * ux + t0.1 * uy;
    let align1 = t1.0 * ux + t1.1 * uy;
    let dot = t0.0 * t1.0 + t0.1 * t1.1;

    // Fast path: dead-straight connector needs only 2 vertices!
    if dot > 0.998 && align0 > 0.998 && align1 > 0.998 {
        return PolyLine::new(vec![p0, p1]).ok();
    }

    let handle = (dist * 0.35).min(dist * 0.45);
    let c1x = p0.x() + t0.0 * handle;
    let c1y = p0.y() + t0.1 * handle;
    let c2x = p1.x() - t1.0 * handle;
    let c2y = p1.y() - t1.1 * handle;

    let steps: usize = match lod {
        RailwayLod::Low => 4,
        RailwayLod::Medium => ((dist / 2.5).ceil() as usize).clamp(4, 8),
        RailwayLod::High => ((dist / 1.5).ceil() as usize).clamp(6, 16),
        RailwayLod::CloseUp3D => ((dist / 0.7).ceil() as usize).clamp(8, 28),
    };

    let mut pts = Vec::with_capacity(steps + 1);
    pts.push(p0);
    for s in 1..steps {
        let t = s as f64 / steps as f64;
        let u = 1.0 - t;
        let uu = u * u;
        let tt = t * t;
        let x = uu * u * p0.x() + 3.0 * uu * t * c1x + 3.0 * u * tt * c2x + tt * t * p1.x();
        let y = uu * u * p0.y() + 3.0 * uu * t * c1y + 3.0 * u * tt * c2y + tt * t * p1.y();
        let pt = Pt2D::new(x, y);
        if pt.dist_to(*pts.last().unwrap()) > Distance::meters(0.02) {
            pts.push(pt);
        }
    }
    if p1.dist_to(*pts.last().unwrap()) > Distance::meters(0.02) {
        pts.push(p1);
    }
    PolyLine::new(pts).ok()
}

pub(super) fn append_oriented_rect(
    center: Pt2D,
    ux: f64,
    uy: f64,
    length: f64,
    thickness: f64,
    gps: &GpsProjector,
    out: &mut FlatPolygons,
) {
    let hl = length / 2.0;
    let hw = thickness / 2.0;
    let tx = ux * hw;
    let ty = uy * hw;
    let nx = -uy * hl;
    let ny = ux * hl;
    let cx = center.x();
    let cy = center.y();

    let c0 = gps.project_xy(cx - tx - nx, cy - ty - ny);
    let c1 = gps.project_xy(cx + tx - nx, cy + ty - ny);
    let c2 = gps.project_xy(cx + tx + nx, cy + ty + ny);
    let c3 = gps.project_xy(cx - tx + nx, cy - ty + ny);
    out.push_rect(c0, c1, c2, c3);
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
        // High: ballast + sleepers (batched) + rails (batched) + third rail + 2*(terminus bed + buffer frame + buffer stop)
        assert_eq!(high.len(), 10);
        // Turning off buffer stops returns to 4 features
        let mut no_stops = RailwayRenderOptions::for_lod(RailwayLod::High);
        no_stops.draw_buffer_stops = false;
        assert_eq!(
            streets.railway_features(&Filter::All, &no_stops).unwrap().len(),
            4
        );
        // Unbatched emits one feature per sleeper -> far more features
        assert!(unbatched.len() > 30);
    }

    #[test]
    fn test_intersection_continuity_and_switch_pairing() {
        let mut streets = StreetNetwork::blank();
        let mut bounds = GPSBounds::new();
        bounds.update(LonLat::new(-122.34, 47.62));
        bounds.update(LonLat::new(-122.33, 47.63));
        streets.gps_bounds = bounds;

        // 3-way railway switch: west stem into center, diverging east & northeast.
        let p_w = Pt2D::new(10.0, 20.0);
        let p_c = Pt2D::new(30.0, 20.0);
        let p_e = Pt2D::new(50.0, 20.0);
        let p_ne = Pt2D::new(50.0, 26.0);
        let iw = streets.insert_intersection(
            Vec::new(),
            p_w,
            IntersectionKind::MapEdge,
            IntersectionControl::Uncontrolled,
        );
        let ic = streets.insert_intersection(
            Vec::new(),
            p_c,
            IntersectionKind::Intersection,
            IntersectionControl::Uncontrolled,
        );
        let ie = streets.insert_intersection(
            Vec::new(),
            p_e,
            IntersectionKind::MapEdge,
            IntersectionControl::Uncontrolled,
        );
        let ine = streets.insert_intersection(
            Vec::new(),
            p_ne,
            IntersectionKind::MapEdge,
            IntersectionControl::Uncontrolled,
        );

        let mut tags = Tags::empty();
        tags.insert("railway", "rail");
        tags.insert("gauge", "1435");
        for (a, b, pa, pb) in [(iw, ic, p_w, p_c), (ic, ie, p_c, p_e), (ic, ine, p_c, p_ne)] {
            let id = streets.next_road_id();
            let pl = PolyLine::must_new(vec![pa, pb]);
            streets.insert_road(Road::new(
                id,
                Vec::new(),
                a,
                b,
                pl,
                tags.clone(),
                &MapConfig::default(),
            ));
        }

        let feats = streets
            .railway_features(
                &Filter::All,
                &RailwayRenderOptions::for_lod(RailwayLod::High),
            )
            .unwrap();
        let inter_feats: Vec<_> = feats
            .iter()
            .filter(|f| f.property("intersection").is_some())
            .collect();
        // Should emit track bed + sleepers + continuous rails across the switch intersection
        assert!(inter_feats.iter().any(|f| {
            f.property("type").and_then(|v| v.as_str()) == Some("rail ballast")
        }));
        assert!(inter_feats
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail")));

        // Disabling intersection tracks removes all intersection features (map edges have no buffer stops)
        let mut no_inter = RailwayRenderOptions::for_lod(RailwayLod::High);
        no_inter.draw_intersection_tracks = false;
        let feats_no_inter = streets.railway_features(&Filter::All, &no_inter).unwrap();
        assert!(feats_no_inter
            .iter()
            .all(|f| f.property("intersection").is_none()));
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
        let mut road_net = make_single_road_network(road_tags, 25.0);
        let mut road_opts = RailwayRenderOptions::for_lod(RailwayLod::High);
        // Enabled by default when no separate railway=tram overlaps the street
        assert_eq!(
            road_net
                .railway_features(&Filter::All, &road_opts)
                .unwrap()
                .len(),
            2
        );
        // Can be explicitly turned off via flag
        road_opts.include_embedded_on_roads = false;
        assert!(road_net
            .railway_features(&Filter::All, &road_opts)
            .unwrap()
            .is_empty());

        // Adding an overlapping explicit railway=tram deduplicates the synthetic embedded rails
        let mut tram_tags = Tags::empty();
        tram_tags.insert("railway", "tram");
        tram_tags.insert("embedded", "yes");
        let p0 = Pt2D::new(10.0, 10.5);
        let p1 = Pt2D::new(35.0, 10.5);
        let t0 = road_net.insert_intersection(
            Vec::new(),
            p0,
            IntersectionKind::MapEdge,
            IntersectionControl::Uncontrolled,
        );
        let t1 = road_net.insert_intersection(
            Vec::new(),
            p1,
            IntersectionKind::MapEdge,
            IntersectionControl::Uncontrolled,
        );
        let tid = road_net.next_road_id();
        road_net.insert_road(Road::new(
            tid,
            Vec::new(),
            t0,
            t1,
            PolyLine::must_new(vec![p0, p1]),
            tram_tags,
            &MapConfig::default(),
        ));
        road_opts.include_embedded_on_roads = true;
        let deduped = road_net
            .railway_features(&Filter::All, &road_opts)
            .unwrap();
        // Only the explicit tram way's grooves + rails are emitted on roads (2 features, zero from
        // the deduplicated highway), plus clean MapEdge stub extensions on t0/t1.
        let road_feats: Vec<_> = deduped
            .iter()
            .filter(|f| f.property("road").is_some())
            .collect();
        assert_eq!(road_feats.len(), 2);
        assert!(road_feats
            .iter()
            .all(|f| f.property("road").and_then(|v| v.as_u64()) == Some(tid.0 as u64)));

        // Partial JSON deserialization fills remaining flags from defaults
        let parsed: RailwayRenderOptions =
            serde_json::from_str(r#"{"lod":"Low","draw_sleepers":false}"#).unwrap();
        assert_eq!(parsed.lod, RailwayLod::Low);
        assert!(!parsed.draw_sleepers);
        assert!(parsed.batch_multi_polygons);
    }

    #[test]
    fn test_cartographic_and_transit_map_styles() {
        let mut rail_tags = Tags::empty();
        rail_tags.insert("railway", "rail");
        let rail_net = make_single_road_network(rail_tags, 40.0);

        // Cartographic alternating dashes: casing + dashes + 2 dead-end terminus T-caps
        let dash_feats = rail_net
            .railway_features(&Filter::All, &RailwayRenderOptions::cartographic(RailwayLod::Medium))
            .unwrap();
        let dash_types: Vec<_> = dash_feats
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(
            dash_types,
            vec![
                "rail map casing",
                "rail map dash",
                "rail map terminus",
                "rail map terminus"
            ]
        );

        // Cartographic cross-ticks: spine line + perpendicular ticks + 2 terminus T-caps
        let tick_feats = rail_net
            .railway_features(
                &Filter::All,
                &RailwayRenderOptions::cartographic_ticks(RailwayLod::Medium),
            )
            .unwrap();
        let tick_types: Vec<_> = tick_feats
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(
            tick_types,
            vec![
                "rail map line",
                "rail map tick",
                "rail map terminus",
                "rail map terminus"
            ]
        );

        // TransitMap: clean halo + line at Medium, + highlight at High (+ 2 terminus T-caps)
        let transit_med = rail_net
            .railway_features(&Filter::All, &RailwayRenderOptions::transit_map(RailwayLod::Medium))
            .unwrap();
        let transit_med_types: Vec<_> = transit_med
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(
            transit_med_types,
            vec![
                "transit map halo",
                "transit map line",
                "rail map terminus",
                "rail map terminus"
            ]
        );

        let transit_high = rail_net
            .railway_features(&Filter::All, &RailwayRenderOptions::transit_map(RailwayLod::High))
            .unwrap();
        let transit_high_types: Vec<_> = transit_high
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(
            transit_high_types,
            vec![
                "transit map halo",
                "transit map line",
                "transit map highlight",
                "rail map terminus",
                "rail map terminus"
            ]
        );

        // Streetcar in Cartographic style uses sleek tram casing + tram line
        let mut tram_tags = Tags::empty();
        tram_tags.insert("railway", "tram");
        let tram_net = make_single_road_network(tram_tags, 30.0);
        let tram_feats = tram_net
            .railway_features(&Filter::All, &RailwayRenderOptions::cartographic(RailwayLod::High))
            .unwrap();
        let tram_types: Vec<_> = tram_feats
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(tram_types, vec!["tram map casing", "tram map line"]);

        // Bridge railway in Cartographic & TransitMap emits bridge deck mask + flanking bridge casings + flared abutments
        let mut br_tags = Tags::empty();
        br_tags.insert("railway", "rail");
        br_tags.insert("bridge", "viaduct");
        let br_net = make_single_road_network(br_tags, 30.0);
        let br_carto = br_net
            .railway_features(&Filter::All, &RailwayRenderOptions::cartographic(RailwayLod::Medium))
            .unwrap();
        let br_types: Vec<_> = br_carto
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(br_types.contains(&"rail map bridge deck"));
        assert!(br_types.contains(&"rail map bridge"));
        // 2 parallel bridge rails + 4 flared abutment wings (2 per terminus end) = 6 rings
        let br_feat = br_carto
            .iter()
            .find(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail map bridge"))
            .unwrap();
        match &br_feat.geometry.as_ref().unwrap().value {
            geojson::Value::MultiPolygon(polys) => assert_eq!(polys.len(), 6),
            _ => panic!("expected MultiPolygon with 2 bridge rails + 4 abutment wings"),
        }

        // World-coordinate phase locking: two halves of a straight track digitized in OPPOSITE
        // directions produce identical dash sets (zero double-white seam merger!).
        let mut bounds = GPSBounds::new();
        bounds.update(LonLat::new(-122.34, 47.62));
        bounds.update(LonLat::new(-122.33, 47.63));
        let proj = GpsProjector::new(&bounds, 7);
        let fwd = PolyLine::must_new(vec![Pt2D::new(10.0, 20.0), Pt2D::new(35.0, 20.0)]);
        let rev = PolyLine::must_new(vec![Pt2D::new(35.0, 20.0), Pt2D::new(10.0, 20.0)]);
        let mut p_fwd = FlatPolygons::new();
        let mut p_rev = FlatPolygons::new();
        crate::render::railways_map_styles::append_dash_rings(&fwd, 3.8, 3.8, 0.6, &proj, &mut p_fwd);
        crate::render::railways_map_styles::append_dash_rings(&rev, 3.8, 3.8, 0.6, &proj, &mut p_rev);
        assert_eq!(
            p_fwd.len(),
            p_rev.len(),
            "Phase-locked dashes must emit the same dash count regardless of digitization direction"
        );
    }

    #[test]
    fn test_closeup_3d_lod_and_attributes() {
        let mut opts = RailwayRenderOptions::world_3d();
        assert_eq!(opts.lod, RailwayLod::CloseUp3D);
        assert!(opts.emit_3d_attributes);
        assert!(opts.draw_ballast_shoulders);
        assert!(opts.draw_rail_foot);
        assert!(opts.draw_fasteners);
        assert!(opts.draw_catenary);
        assert!(opts.draw_bridge_parapets);
        assert!(opts.draw_switch_details);
        assert!(opts.draw_tram_aprons);
        assert!(opts.draw_crossing_posts);

        // 1. Heavy rail with overhead catenary on ballast
        let mut rail_tags = Tags::empty();
        rail_tags.insert("railway", "rail");
        rail_tags.insert("electrified", "contact_line");
        let rail_net = make_single_road_network(rail_tags, 45.0);
        opts.draw_buffer_stops = false;
        let feats = rail_net.railway_features(&Filter::All, &opts).unwrap();
        let types: Vec<_> = feats
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(types.contains(&"rail ballast shoulder"));
        assert!(types.contains(&"rail ballast"));
        assert!(types.contains(&"rail sleeper"));
        assert!(types.contains(&"rail fastener"));
        assert!(types.contains(&"rail base"));
        assert!(types.contains(&"rail"));
        assert!(types.contains(&"catenary wire"));
        assert!(types.contains(&"catenary messenger"));
        assert!(types.contains(&"catenary base"));
        assert!(types.contains(&"catenary mast"));
        assert!(types.contains(&"catenary arm"));
        assert!(types.contains(&"catenary stay"));

        // Every feature carries physical 3D extrusion attributes
        for f in &feats {
            assert!(f.property("base_height_m").and_then(|v| v.as_f64()).is_some());
            assert!(f.property("height_m").and_then(|v| v.as_f64()).is_some());
            assert!(f.property("material").and_then(|v| v.as_str()).is_some());
        }
        // Rail head sits above rail foot, which sits above sleeper
        let base_h = |t: &str| {
            feats
                .iter()
                .find(|f| f.property("type").and_then(|v| v.as_str()) == Some(t))
                .unwrap()
                .property("base_height_m")
                .unwrap()
                .as_f64()
                .unwrap()
        };
        assert!(base_h("rail") > base_h("rail base"));
        assert!(base_h("rail base") > base_h("rail sleeper"));
        assert!(base_h("catenary wire") > 5.0);
        assert!(base_h("catenary messenger") > base_h("catenary wire"));

        // 2. Viaduct bridge emits raised concrete parapets
        let mut bridge_tags = Tags::empty();
        bridge_tags.insert("railway", "rail");
        bridge_tags.insert("bridge", "viaduct");
        let bridge_net = make_single_road_network(bridge_tags, 30.0);
        let bridge_feats = bridge_net.railway_features(&Filter::All, &opts).unwrap();
        assert!(bridge_feats
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail bridge parapet")));

        // 3. Embedded streetcar sits flush with street surface + emits header aprons and overhead wire
        let mut tram_tags = Tags::empty();
        tram_tags.insert("railway", "tram");
        tram_tags.insert("embedded", "yes");
        let tram_net = make_single_road_network(tram_tags, 30.0);
        let tram_feats = tram_net.railway_features(&Filter::All, &opts).unwrap();
        assert!(tram_feats
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("tram apron")));
        assert!(tram_feats
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("catenary wire")));
        // Embedded streetcars should NOT plant trackside masts in car lanes
        assert!(!tram_feats
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("catenary mast")));
        // Embedded streetcar rails sit flush (< 0.05m base height)
        let tram_rail = tram_feats
            .iter()
            .find(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail"))
            .unwrap();
        assert!(tram_rail.property("base_height_m").unwrap().as_f64().unwrap() < 0.05);

        // 4. Rail-road grade crossing emits full 3D signal mast assembly (base, post, head, lamps, crossbuck)
        let mut xnet = StreetNetwork::blank();
        let mut xbounds = GPSBounds::new();
        xbounds.update(LonLat::new(-122.34, 47.62));
        xbounds.update(LonLat::new(-122.33, 47.63));
        xnet.gps_bounds = xbounds;
        let ic = xnet.insert_intersection(
            Vec::new(),
            Pt2D::new(30.0, 30.0),
            IntersectionKind::Intersection,
            IntersectionControl::Uncontrolled,
        );
        let iw = xnet.insert_intersection(Vec::new(), Pt2D::new(10.0, 30.0), IntersectionKind::MapEdge, IntersectionControl::Uncontrolled);
        let ie = xnet.insert_intersection(Vec::new(), Pt2D::new(50.0, 30.0), IntersectionKind::MapEdge, IntersectionControl::Uncontrolled);
        let ino = xnet.insert_intersection(Vec::new(), Pt2D::new(30.0, 10.0), IntersectionKind::MapEdge, IntersectionControl::Uncontrolled);
        let iso = xnet.insert_intersection(Vec::new(), Pt2D::new(30.0, 50.0), IntersectionKind::MapEdge, IntersectionControl::Uncontrolled);

        let mut xrail_tags = Tags::empty();
        xrail_tags.insert("railway", "light_rail");
        for (a, b, pa, pb) in [
            (iw, ic, Pt2D::new(10.0, 30.0), Pt2D::new(30.0, 30.0)),
            (ic, ie, Pt2D::new(30.0, 30.0), Pt2D::new(50.0, 30.0)),
        ] {
            let rid = xnet.next_road_id();
            xnet.insert_road(Road::new(rid, Vec::new(), a, b, PolyLine::must_new(vec![pa, pb]), xrail_tags.clone(), &MapConfig::default()));
        }
        let mut xroad_tags = Tags::empty();
        xroad_tags.insert("highway", "secondary");
        xroad_tags.insert("lanes", "2");
        for (a, b, pa, pb) in [
            (ino, ic, Pt2D::new(30.0, 10.0), Pt2D::new(30.0, 30.0)),
            (ic, iso, Pt2D::new(30.0, 30.0), Pt2D::new(30.0, 50.0)),
        ] {
            let rid = xnet.next_road_id();
            xnet.insert_road(Road::new(rid, Vec::new(), a, b, PolyLine::must_new(vec![pa, pb]), xroad_tags.clone(), &MapConfig::default()));
        }
        let xfeats = xnet.railway_features(&Filter::All, &opts).unwrap();
        let xtypes: Vec<_> = xfeats
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(xtypes.contains(&"rail crossing base"));
        assert!(xtypes.contains(&"rail crossing post"));
        assert!(xtypes.contains(&"rail crossing head"));
        assert!(xtypes.contains(&"rail crossing light"));
        assert!(xtypes.contains(&"rail crossing crossbuck"));
    }

    #[test]
    fn test_gps_projector_compact_geojson_and_grass_borders() {
        let mut bounds = GPSBounds::new();
        bounds.update(LonLat::new(-122.34, 47.62));
        bounds.update(LonLat::new(-122.33, 47.63));

        // 1. Unrounded GpsProjector matches geom's Pt2D::to_gps to floating-point accuracy
        let exact = GpsProjector::new(&bounds, 0);
        for (x, y) in [(0.0, 0.0), (123.45, 67.89), (512.0, 800.25)] {
            let expected = Pt2D::new(x, y).to_gps(&bounds);
            let [lon, lat] = exact.project_xy(x, y);
            assert!((lon - expected.x()).abs() < 1e-12);
            assert!((lat - expected.y()).abs() < 1e-12);
        }

        // 2. Rounded GpsProjector stays within 1e-7 deg (~1.1 cm)
        let rounded = GpsProjector::new(&bounds, 7);
        let expected = Pt2D::new(123.45, 67.89).to_gps(&bounds);
        let [rlon, rlat] = rounded.project_xy(123.45, 67.89);
        assert!((rlon - expected.x()).abs() <= 1e-7);
        assert!((rlat - expected.y()).abs() <= 1e-7);

        // 3. Compact GeoJSON is significantly smaller than pretty-printed JSON and stays valid
        let mut rail_tags = Tags::empty();
        rail_tags.insert("railway", "rail");
        let net = make_single_road_network(rail_tags, 40.0);
        let compact_opts = RailwayRenderOptions::for_lod(RailwayLod::High);
        let mut pretty_opts = compact_opts.clone();
        pretty_opts.compact_geojson = false;
        let compact_json = net.to_railways_geojson(&Filter::All, &compact_opts).unwrap();
        let pretty_json = net.to_railways_geojson(&Filter::All, &pretty_opts).unwrap();
        assert!(compact_json.len() * 2 < pretty_json.len());
        assert!(serde_json::from_str::<serde_json::Value>(&compact_json).is_ok());

        // 4. Grassy tramway emits concrete curb edging ("rail grass border") at High/CloseUp3D
        let mut grass_tags = Tags::empty();
        grass_tags.insert("railway", "tram");
        grass_tags.insert("surface", "grass");
        let grass_net = make_single_road_network(grass_tags, 30.0);
        let grass_feats = grass_net
            .railway_features(&Filter::All, &RailwayRenderOptions::world_3d())
            .unwrap();
        assert!(grass_feats
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail bed grass")));
        assert!(grass_feats
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail grass border")));
    }

    #[test]
    fn test_platforms_and_stops_rendering() {
        let mut plat_tags = Tags::empty();
        plat_tags.insert("highway", "footway");
        plat_tags.insert("railway", "platform");
        plat_tags.insert("light_rail", "yes");
        plat_tags.insert("tactile_paving", "yes");
        let mut net = make_single_road_network(plat_tags, 35.0);
        net.railway_stops.push(crate::RailwayStop {
            pt: Pt2D::new(25.0, 10.0),
            kind: RailwayKind::LightRail,
            name: Some("Central Station".to_string()),
            ref_code: Some("100".to_string()),
            is_station: true,
        });

        // 1. CloseUp3D emits platform deck, tactile strips, shelter pillars, benches, signage, canopy, and stop marker
        let feats_3d = net
            .railway_features(&Filter::All, &RailwayRenderOptions::world_3d())
            .unwrap();
        let types_3d: Vec<_> = feats_3d
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(types_3d.contains(&"rail platform"));
        assert!(types_3d.contains(&"rail platform tactile"));
        assert!(types_3d.contains(&"rail platform pillar"));
        assert!(types_3d.contains(&"rail platform bench"));
        assert!(types_3d.contains(&"rail platform sign"));
        assert!(types_3d.contains(&"rail platform canopy"));
        assert!(types_3d.contains(&"rail stop marker"));
        for f in &feats_3d {
            assert!(f.property("base_height_m").and_then(|v| v.as_f64()).is_some());
            assert!(f.property("height_m").and_then(|v| v.as_f64()).is_some());
        }

        // 2. TransitMap emits map platform bar + circular station bullseye (halo + dot) with name
        let feats_map = net
            .railway_features(&Filter::All, &RailwayRenderOptions::transit_map(RailwayLod::High))
            .unwrap();
        let types_map: Vec<_> = feats_map
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(types_map.contains(&"rail map platform"));
        assert!(types_map.contains(&"transit stop halo"));
        assert!(types_map.contains(&"transit stop dot"));
        let stop_dot = feats_map
            .iter()
            .find(|f| f.property("type").and_then(|v| v.as_str()) == Some("transit stop dot"))
            .unwrap();
        assert_eq!(
            stop_dot.property("name").and_then(|v| v.as_str()),
            Some("Central Station")
        );

        // 3. Disabling draw_platforms_and_stops suppresses all platform and stop features
        let mut no_plat = RailwayRenderOptions::world_3d();
        no_plat.draw_platforms_and_stops = false;
        assert!(net.railway_features(&Filter::All, &no_plat).unwrap().is_empty());
    }

    #[test]
    fn test_ribbon_spine_and_3d_structures() {
        // 1. Viaduct bridge at CloseUp3D emits both parapets and architectural pilasters
        let mut bridge_tags = Tags::empty();
        bridge_tags.insert("railway", "rail");
        bridge_tags.insert("bridge", "yes");
        let bridge_net = make_single_road_network(bridge_tags, 40.0);
        let bridge_feats = bridge_net
            .railway_features(&Filter::All, &RailwayRenderOptions::world_3d())
            .unwrap();
        let bridge_types: Vec<_> = bridge_feats
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(bridge_types.contains(&"rail bridge parapet"));
        assert!(bridge_types.contains(&"rail bridge pilaster"));

        // 2. Non-MapEdge platform terminus emits a concrete ramp cap (no dark asphalt stub)
        let mut plat_tags = Tags::empty();
        plat_tags.insert("highway", "footway");
        plat_tags.insert("railway", "platform");
        plat_tags.insert("light_rail", "yes");
        let mut plat_net = make_single_road_network(plat_tags, 30.0);
        let dst = plat_net.roads.values().next().unwrap().dst_i;
        plat_net.intersections.get_mut(&dst).unwrap().kind = IntersectionKind::Terminus;
        let plat_feats = plat_net
            .railway_features(&Filter::All, &RailwayRenderOptions::world_3d())
            .unwrap();
        assert!(plat_feats
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail platform ramp")));

        // 3. Non-MapEdge railway terminus at CloseUp3D emits buffer frame, red beam, and pads
        let mut term_tags = Tags::empty();
        term_tags.insert("railway", "subway");
        let mut term_net = make_single_road_network(term_tags, 30.0);
        let dst_r = term_net.roads.values().next().unwrap().dst_i;
        term_net.intersections.get_mut(&dst_r).unwrap().kind = IntersectionKind::Terminus;
        let term_feats = term_net
            .railway_features(&Filter::All, &RailwayRenderOptions::world_3d())
            .unwrap();
        let term_types: Vec<_> = term_feats
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(term_types.contains(&"rail buffer frame"));
        assert!(term_types.contains(&"rail buffer stop"));
        assert!(term_types.contains(&"rail buffer pad"));
    }

    #[test]
    fn test_map_edge_stubs_and_parallel_dedup() {
        // 1. Clipped MapEdge pure-rail intersection extends the road's own bed + rails seamlessly
        //    into the boundary polygon with zero extra intersection features and no buffer stop.
        let mut tags = Tags::empty();
        tags.insert("railway", "subway");
        tags.insert("tracks", "2");
        let mut net = make_single_road_network(tags, 30.0);
        let dst = net.roads.values().next().unwrap().dst_i;
        {
            let inter = net.intersections.get_mut(&dst).unwrap();
            inter.kind = IntersectionKind::MapEdge;
            // Give the MapEdge intersection a realistic polygon extending east to x=44.5
            inter.polygon = geom::Polygon::rectangle(6.0, 6.0).translate(41.5, 10.0);
        }
        let feats = net
            .railway_features(&Filter::All, &RailwayRenderOptions::for_lod(RailwayLod::High))
            .unwrap();
        let edge_feats: Vec<_> = feats
            .iter()
            .filter(|f| f.property("intersection").and_then(|v| v.as_u64()) == Some(dst.0 as u64))
            .collect();
        assert!(
            edge_feats.is_empty(),
            "MapEdge extension should be folded into the road with zero extra intersection features"
        );
        // Verify the road's concrete bed and steel rails extend past x=43.0 into the MapEdge cap.
        let min_expected_lon = Pt2D::new(43.0, 10.0).to_gps(&net.gps_bounds).x();
        let max_lon_of = |ftype: &str| -> f64 {
            let f = feats
                .iter()
                .find(|f| {
                    f.property("road").is_some()
                        && f.property("type").and_then(|v| v.as_str()) == Some(ftype)
                })
                .unwrap();
            let mut max_lon = f64::NEG_INFINITY;
            match &f.geometry.as_ref().unwrap().value {
                geojson::Value::Polygon(rings) => {
                    for p in &rings[0] {
                        max_lon = max_lon.max(p[0]);
                    }
                }
                geojson::Value::MultiPolygon(polys) => {
                    for poly in polys {
                        for p in &poly[0] {
                            max_lon = max_lon.max(p[0]);
                        }
                    }
                }
                _ => panic!("unexpected geometry"),
            }
            max_lon
        };
        assert!(max_lon_of("rail bed concrete") > min_expected_lon);
        assert!(max_lon_of("rail") > min_expected_lon);

        // 2. Parallel end-overlapping explicit tramway deduplicates embedded_rails highway,
        //    whereas a perpendicular crossing tramway does NOT suppress embedded_rails!
        let mut street_net = StreetNetwork::blank();
        let mut bounds = GPSBounds::new();
        bounds.update(LonLat::new(-122.34, 47.62));
        bounds.update(LonLat::new(-122.33, 47.63));
        street_net.gps_bounds = bounds;

        let mut hwy_tags = Tags::empty();
        hwy_tags.insert("highway", "primary");
        hwy_tags.insert("lanes", "2");
        hwy_tags.insert("embedded_rails", "tram");
        let h0 = street_net.insert_intersection(
            Vec::new(),
            Pt2D::new(0.0, 20.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let h1 = street_net.insert_intersection(
            Vec::new(),
            Pt2D::new(60.0, 20.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let hwy_id = street_net.next_road_id();
        street_net.insert_road(Road::new(
            hwy_id,
            Vec::new(),
            h0,
            h1,
            PolyLine::must_new(vec![Pt2D::new(0.0, 20.0), Pt2D::new(60.0, 20.0)]),
            hwy_tags,
            &MapConfig::default(),
        ));

        // Add a PERPENDICULAR explicit tramway crossing the middle of the street: should NOT deduplicate!
        let mut perp_tags = Tags::empty();
        perp_tags.insert("railway", "tram");
        let p0 = street_net.insert_intersection(
            Vec::new(),
            Pt2D::new(30.0, 0.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let p1 = street_net.insert_intersection(
            Vec::new(),
            Pt2D::new(30.0, 40.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let perp_id = street_net.next_road_id();
        street_net.insert_road(Road::new(
            perp_id,
            Vec::new(),
            p0,
            p1,
            PolyLine::must_new(vec![Pt2D::new(30.0, 0.0), Pt2D::new(30.0, 40.0)]),
            perp_tags,
            &MapConfig::default(),
        ));

        let opts = RailwayRenderOptions::for_lod(RailwayLod::High);
        let feats_perp = street_net.railway_features(&Filter::All, &opts).unwrap();
        assert!(
            feats_perp
                .iter()
                .any(|f| f.property("road").and_then(|v| v.as_u64()) == Some(hwy_id.0 as u64)),
            "Perpendicular crossing tramway must not suppress embedded_rails on street"
        );

        // Now add a PARALLEL tramway overlapping only the east 15% of the street: MUST deduplicate!
        let mut par_tags = Tags::empty();
        par_tags.insert("railway", "tram");
        let r0 = street_net.insert_intersection(
            Vec::new(),
            Pt2D::new(52.0, 21.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let r1 = street_net.insert_intersection(
            Vec::new(),
            Pt2D::new(75.0, 21.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let par_id = street_net.next_road_id();
        street_net.insert_road(Road::new(
            par_id,
            Vec::new(),
            r0,
            r1,
            PolyLine::must_new(vec![Pt2D::new(52.0, 21.0), Pt2D::new(75.0, 21.0)]),
            par_tags,
            &MapConfig::default(),
        ));
        let feats_par = street_net.railway_features(&Filter::All, &opts).unwrap();
        assert!(
            !feats_par
                .iter()
                .any(|f| f.property("road").and_then(|v| v.as_u64()) == Some(hwy_id.0 as u64)),
            "Parallel overlapping explicit tramway must deduplicate embedded_rails highway"
        );
    }

    #[test]
    fn test_unified_parallel_viaducts_and_catenary() {
        let mut net = StreetNetwork::blank();
        net.gps_bounds = GPSBounds::from(vec![
            geom::LonLat::new(-122.34, 47.60),
            geom::LonLat::new(-122.32, 47.62),
        ]);

        let add_bridge_track = |net: &mut StreetNetwork, y: f64| -> crate::RoadID {
            let mut tags = Tags::empty();
            tags.insert("railway", "rail");
            tags.insert("bridge", "viaduct");
            tags.insert("electrified", "contact_line");
            tags.insert("layer", "1");
            let i0 = net.insert_intersection(
                Vec::new(),
                Pt2D::new(10.0, y),
                IntersectionKind::Terminus,
                IntersectionControl::Uncontrolled,
            );
            let i1 = net.insert_intersection(
                Vec::new(),
                Pt2D::new(70.0, y),
                IntersectionKind::Terminus,
                IntersectionControl::Uncontrolled,
            );
            let rid = net.next_road_id();
            net.insert_road(Road::new(
                rid,
                Vec::new(),
                i0,
                i1,
                PolyLine::must_new(vec![Pt2D::new(10.0, y), Pt2D::new(70.0, y)]),
                tags,
                &MapConfig::default(),
            ));
            rid
        };

        // Two parallel electrified viaduct tracks 4.4 m apart, digitized in the same direction (+x).
        let r_north = add_bridge_track(&mut net, 20.0);
        let r_south = add_bridge_track(&mut net, 24.4);

        let poly_count = |feats: &[Feature], rid: crate::RoadID, ty: &str| -> usize {
            feats
                .iter()
                .filter(|f| {
                    f.property("road").and_then(|v| v.as_u64()) == Some(rid.0 as u64)
                        && f.property("type").and_then(|v| v.as_str()) == Some(ty)
                })
                .map(|f| match f.geometry.as_ref().map(|g| &g.value) {
                    Some(geojson::Value::Polygon(_)) => 1,
                    Some(geojson::Value::MultiPolygon(mp)) => mp.len(),
                    _ => 0,
                })
                .sum()
        };

        // 1. Unified CloseUp3D: each track emits ONLY 1 outer parapet (not 2!), and masts sit on
        // opposite exterior sides (r_north shifts to -y, r_south stays on +y).
        let opts_3d = RailwayRenderOptions::world_3d();
        let f3d = net.railway_features(&Filter::All, &opts_3d).unwrap();
        assert_eq!(poly_count(&f3d, r_north, "rail bridge parapet"), 1);
        assert_eq!(poly_count(&f3d, r_south, "rail bridge parapet"), 1);

        let mast_mean_lat = |rid: crate::RoadID| -> f64 {
            let f = f3d
                .iter()
                .find(|f| {
                    f.property("road").and_then(|v| v.as_u64()) == Some(rid.0 as u64)
                        && f.property("type").and_then(|v| v.as_str()) == Some("catenary mast")
                })
                .expect("expected catenary mast");
            let ring = match &f.geometry.as_ref().unwrap().value {
                geojson::Value::Polygon(p) => &p[0],
                geojson::Value::MultiPolygon(mp) => &mp[0][0],
                _ => panic!("expected polygon"),
            };
            ring.iter().map(|c| c[1]).sum::<f64>() / ring.len() as f64
        };
        let rail_mean_lat = |rid: crate::RoadID| -> f64 {
            let f = f3d
                .iter()
                .find(|f| {
                    f.property("road").and_then(|v| v.as_u64()) == Some(rid.0 as u64)
                        && f.property("type").and_then(|v| v.as_str()) == Some("rail")
                })
                .expect("expected rail");
            let ring = match &f.geometry.as_ref().unwrap().value {
                geojson::Value::MultiPolygon(mp) => &mp[0][0],
                _ => panic!("expected multipolygon"),
            };
            ring.iter().map(|c| c[1]).sum::<f64>() / ring.len() as f64
        };
        // Note: GPS latitude decreases as map y increases, so r_north (-y exterior) has HIGHER lat
        // than its rail, while r_south (+y exterior) has LOWER lat than its rail!
        assert!(
            mast_mean_lat(r_north) > rail_mean_lat(r_north),
            "r_north catenary mast should flip to exterior (-y / higher lat) side"
        );
        assert!(
            mast_mean_lat(r_south) < rail_mean_lat(r_south),
            "r_south catenary mast should remain on exterior (+y / lower lat) side"
        );

        // 2. Unified Cartographic map style: 1 outer bridge casing + 2 outer abutment wings = 3 rings
        // per track (instead of 6 rings with interior walls & inward wings).
        let opts_map = RailwayRenderOptions::cartographic(RailwayLod::Medium);
        let fmap = net.railway_features(&Filter::All, &opts_map).unwrap();
        assert_eq!(poly_count(&fmap, r_north, "rail map bridge"), 3);
        assert_eq!(poly_count(&fmap, r_south, "rail map bridge"), 3);

        // 3. Disabling `unify_parallel_corridors` restores isolated per-way parapets & bridge casings.
        let mut opts_ununified = opts_3d.clone();
        opts_ununified.unify_parallel_corridors = false;
        let f3d_raw = net.railway_features(&Filter::All, &opts_ununified).unwrap();
        assert_eq!(poly_count(&f3d_raw, r_north, "rail bridge parapet"), 2);
        assert_eq!(poly_count(&f3d_raw, r_south, "rail bridge parapet"), 2);

        let mut opts_map_raw = opts_map.clone();
        opts_map_raw.unify_parallel_corridors = false;
        let fmap_raw = net.railway_features(&Filter::All, &opts_map_raw).unwrap();
        assert_eq!(poly_count(&fmap_raw, r_north, "rail map bridge"), 6);
        assert_eq!(poly_count(&fmap_raw, r_south, "rail map bridge"), 6);

        // 4. Add a 3rd track on the south edge (y = 28.8) so r_south becomes an INTERIOR middle track:
        // middle track must emit ZERO parapets, ZERO pilasters, ZERO map bridge casings, and ZERO
        // catenary masts while preserving its rails, bridge deck, and overhead catenary wires.
        let r_far_south = add_bridge_track(&mut net, 28.8);
        let f3d_3 = net.railway_features(&Filter::All, &opts_3d).unwrap();
        assert_eq!(poly_count(&f3d_3, r_north, "rail bridge parapet"), 1);
        assert_eq!(poly_count(&f3d_3, r_south, "rail bridge parapet"), 0);
        assert_eq!(poly_count(&f3d_3, r_south, "rail bridge pilaster"), 0);
        assert_eq!(poly_count(&f3d_3, r_south, "catenary mast"), 0);
        assert_eq!(poly_count(&f3d_3, r_south, "catenary wire"), 1);
        assert_eq!(poly_count(&f3d_3, r_far_south, "rail bridge parapet"), 1);

        let fmap_3 = net.railway_features(&Filter::All, &opts_map).unwrap();
        assert_eq!(poly_count(&fmap_3, r_south, "rail map bridge"), 0);
        assert_eq!(poly_count(&fmap_3, r_south, "rail map bridge deck"), 1);

        // 5. Standalone double-track way (`tracks=2`) upgrades to 2-mast portal gantries.
        let mut portal_tags = Tags::empty();
        portal_tags.insert("railway", "rail");
        portal_tags.insert("tracks", "2");
        portal_tags.insert("electrified", "contact_line");
        let portal_net = make_single_road_network(portal_tags, 40.0);
        let portal_feats = portal_net.railway_features(&Filter::All, &opts_3d).unwrap();
        let portal_masts: usize = portal_feats
            .iter()
            .filter(|f| f.property("type").and_then(|v| v.as_str()) == Some("catenary mast"))
            .map(|f| match f.geometry.as_ref().map(|g| &g.value) {
                Some(geojson::Value::Polygon(_)) => 1,
                Some(geojson::Value::MultiPolygon(mp)) => mp.len(),
                _ => 0,
            })
            .sum();
        assert!(
            portal_masts >= 2 && portal_masts % 2 == 0,
            "standalone tracks=2 corridor should emit paired 2-mast portal gantries, got {portal_masts}"
        );
    }

    #[test]
    fn test_tram_spans_third_rail_insulators_and_map_symbols() {
        // 1. Embedded streetcar at CloseUp3D emits transverse overhead span wires + hanger clamps
        let mut tram_tags = Tags::empty();
        tram_tags.insert("railway", "tram");
        tram_tags.insert("embedded", "yes");
        let tram_net = make_single_road_network(tram_tags, 40.0);
        let tram_feats = tram_net
            .railway_features(&Filter::All, &RailwayRenderOptions::world_3d())
            .unwrap();
        let tram_types: Vec<_> = tram_feats
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(tram_types.contains(&"catenary wire"));
        assert!(tram_types.contains(&"catenary span"));
        assert!(tram_types.contains(&"catenary hanger"));
        assert!(!tram_types.contains(&"catenary mast"));

        // 2. 4th-rail subway at CloseUp3D emits ceramic insulator pedestals (2x count of 3rd-rail)
        let mut sub_tags = Tags::empty();
        sub_tags.insert("railway", "subway");
        sub_tags.insert("electrified", "4th_rail");
        let sub_net = make_single_road_network(sub_tags, 20.0);
        let sub_feats = sub_net
            .railway_features(&Filter::All, &RailwayRenderOptions::world_3d())
            .unwrap();
        let ins_feat = sub_feats
            .iter()
            .find(|f| f.property("type").and_then(|v| v.as_str()) == Some("third rail insulator"))
            .expect("expected third rail insulator at CloseUp3D");
        assert_eq!(
            ins_feat.property("material").and_then(|v| v.as_str()),
            Some("ceramic")
        );
        // High LOD does NOT emit CloseUp3D ceramic insulator pedestals
        let sub_high = sub_net
            .railway_features(&Filter::All, &RailwayRenderOptions::for_lod(RailwayLod::High))
            .unwrap();
        assert!(!sub_high
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("third rail insulator")));

        // 3. Cartographic & TransitMap dead-end termini emit crisp perpendicular T-cap bars
        let sub_carto = sub_net
            .railway_features(
                &Filter::All,
                &RailwayRenderOptions::cartographic(RailwayLod::Medium),
            )
            .unwrap();
        let terminus_count = sub_carto
            .iter()
            .filter(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail map terminus"))
            .count();
        assert_eq!(
            terminus_count, 2,
            "single dead-end rail segment with 2 Terminus intersections should emit 2 map terminus T-bars"
        );
        let sub_transit = sub_net
            .railway_features(
                &Filter::All,
                &RailwayRenderOptions::transit_map(RailwayLod::High),
            )
            .unwrap();
        assert!(sub_transit
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail map terminus")));

        // 4. Dedicated rail crossing a driveable road at grade emits St. Andrew's Cross in Cartographic
        // (and stays omitted in clean TransitMap).
        let mut cross_net = StreetNetwork::blank();
        cross_net.gps_bounds = GPSBounds::from(vec![
            geom::LonLat::new(-122.34, 47.60),
            geom::LonLat::new(-122.32, 47.62),
        ]);
        let ic = cross_net.insert_intersection(
            Vec::new(),
            Pt2D::new(30.0, 30.0),
            IntersectionKind::Intersection,
            IntersectionControl::Uncontrolled,
        );
        let iw = cross_net.insert_intersection(
            Vec::new(),
            Pt2D::new(0.0, 30.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let ie = cross_net.insert_intersection(
            Vec::new(),
            Pt2D::new(60.0, 30.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let in_ = cross_net.insert_intersection(
            Vec::new(),
            Pt2D::new(30.0, 0.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let is_ = cross_net.insert_intersection(
            Vec::new(),
            Pt2D::new(30.0, 60.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let mut rtags = Tags::empty();
        rtags.insert("railway", "light_rail");
        for (a, b, pts) in [
            (iw, ic, vec![Pt2D::new(0.0, 30.0), Pt2D::new(26.0, 30.0)]),
            (ic, ie, vec![Pt2D::new(34.0, 30.0), Pt2D::new(60.0, 30.0)]),
        ] {
            let rid = cross_net.next_road_id();
            cross_net.insert_road(Road::new(
                rid,
                Vec::new(),
                a,
                b,
                PolyLine::must_new(pts),
                rtags.clone(),
                &MapConfig::default(),
            ));
        }
        let mut htags = Tags::empty();
        htags.insert("highway", "primary");
        htags.insert("lanes", "2");
        for (a, b, pts) in [
            (in_, ic, vec![Pt2D::new(30.0, 0.0), Pt2D::new(30.0, 26.0)]),
            (ic, is_, vec![Pt2D::new(30.0, 34.0), Pt2D::new(30.0, 60.0)]),
        ] {
            let rid = cross_net.next_road_id();
            cross_net.insert_road(Road::new(
                rid,
                Vec::new(),
                a,
                b,
                PolyLine::must_new(pts),
                htags.clone(),
                &MapConfig::default(),
            ));
        }
        let carto_cross = cross_net
            .railway_features(
                &Filter::All,
                &RailwayRenderOptions::cartographic(RailwayLod::Medium),
            )
            .unwrap();
        assert!(carto_cross
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail map crossing")));
        assert!(carto_cross
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail map crossing halo")));
        let transit_cross = cross_net
            .railway_features(
                &Filter::All,
                &RailwayRenderOptions::transit_map(RailwayLod::High),
            )
            .unwrap();
        assert!(!transit_cross
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail map crossing")));
    }

    #[test]
    fn test_transit_map_solid_bands_and_filtered_intersection_equivalence() {
        // Streetcar / light rail / subway in TransitMap High LOD stay bold solid bands (no white
        // hollow center stripe), whereas heavy rail keeps dashed inner highlights.
        for kind in ["tram", "light_rail", "subway"] {
            let mut tags = Tags::empty();
            tags.insert("railway", kind);
            let net = make_single_road_network(tags, 30.0);
            let feats = net
                .railway_features(
                    &Filter::All,
                    &RailwayRenderOptions::transit_map(RailwayLod::High),
                )
                .unwrap();
            let types: Vec<_> = feats
                .iter()
                .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
                .collect();
            assert!(types.contains(&"transit map halo"));
            assert!(types.contains(&"transit map line"));
            assert!(
                !types.contains(&"transit map highlight"),
                "TransitMap High LOD for {kind} should stay a solid saturated band without a hollow center stripe"
            );
        }

        // O(R_rail) intersection scan for Filter::All must produce byte-identical GeoJSON to
        // Filter::Filtered containing every road and intersection in a mixed road + rail network.
        let mut net = StreetNetwork::blank();
        net.gps_bounds = GPSBounds::from(vec![
            geom::LonLat::new(-122.34, 47.60),
            geom::LonLat::new(-122.32, 47.62),
        ]);
        let mut rtags = Tags::empty();
        rtags.insert("railway", "rail");
        let i0 = net.insert_intersection(
            Vec::new(),
            Pt2D::new(0.0, 10.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let i1 = net.insert_intersection(
            Vec::new(),
            Pt2D::new(30.0, 10.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let r0 = net.next_road_id();
        net.insert_road(Road::new(
            r0,
            Vec::new(),
            i0,
            i1,
            PolyLine::must_new(vec![Pt2D::new(0.0, 10.0), Pt2D::new(30.0, 10.0)]),
            rtags,
            &MapConfig::default(),
        ));
        // Add unrelated non-rail streets
        let mut htags = Tags::empty();
        htags.insert("highway", "residential");
        for k in 0..5 {
            let y = 30.0 + k as f64 * 10.0;
            let a = net.insert_intersection(
                Vec::new(),
                Pt2D::new(0.0, y),
                IntersectionKind::Terminus,
                IntersectionControl::Uncontrolled,
            );
            let b = net.insert_intersection(
                Vec::new(),
                Pt2D::new(30.0, y),
                IntersectionKind::Terminus,
                IntersectionControl::Uncontrolled,
            );
            let rid = net.next_road_id();
            net.insert_road(Road::new(
                rid,
                Vec::new(),
                a,
                b,
                PolyLine::must_new(vec![Pt2D::new(0.0, y), Pt2D::new(30.0, y)]),
                htags.clone(),
                &MapConfig::default(),
            ));
        }

        let all_roads = net.roads.keys().copied().collect();
        let all_inters = net.intersections.keys().copied().collect();
        let explicit_all = Filter::Filtered(all_roads, all_inters);
        for opts in [
            RailwayRenderOptions::world_3d(),
            RailwayRenderOptions::cartographic(RailwayLod::Medium),
            RailwayRenderOptions::transit_map(RailwayLod::High),
        ] {
            let gj_fast = net.to_railways_geojson(&Filter::All, &opts).unwrap();
            let gj_full = net.to_railways_geojson(&explicit_all, &opts).unwrap();
            assert_eq!(gj_fast, gj_full);
        }
    }

    #[test]
    fn test_crossing_gate_booms_and_pedestrian_bollards() {
        let build_crossing = |cross_highway: &str| -> StreetNetwork {
            let mut net = StreetNetwork::blank();
            net.gps_bounds = GPSBounds::from(vec![
                geom::LonLat::new(-122.34, 47.60),
                geom::LonLat::new(-122.32, 47.62),
            ]);
            let ic = net.insert_intersection(
                Vec::new(),
                Pt2D::new(30.0, 30.0),
                IntersectionKind::Intersection,
                IntersectionControl::Uncontrolled,
            );
            let iw = net.insert_intersection(
                Vec::new(),
                Pt2D::new(0.0, 30.0),
                IntersectionKind::Terminus,
                IntersectionControl::Uncontrolled,
            );
            let ie = net.insert_intersection(
                Vec::new(),
                Pt2D::new(60.0, 30.0),
                IntersectionKind::Terminus,
                IntersectionControl::Uncontrolled,
            );
            let in_ = net.insert_intersection(
                Vec::new(),
                Pt2D::new(30.0, 0.0),
                IntersectionKind::Terminus,
                IntersectionControl::Uncontrolled,
            );
            let is_ = net.insert_intersection(
                Vec::new(),
                Pt2D::new(30.0, 60.0),
                IntersectionKind::Terminus,
                IntersectionControl::Uncontrolled,
            );
            let mut rtags = Tags::empty();
            rtags.insert("railway", "light_rail");
            for (a, b, pts) in [
                (iw, ic, vec![Pt2D::new(0.0, 30.0), Pt2D::new(26.0, 30.0)]),
                (ic, ie, vec![Pt2D::new(34.0, 30.0), Pt2D::new(60.0, 30.0)]),
            ] {
                let rid = net.next_road_id();
                net.insert_road(Road::new(
                    rid,
                    Vec::new(),
                    a,
                    b,
                    PolyLine::must_new(pts),
                    rtags.clone(),
                    &MapConfig::default(),
                ));
            }
            let mut ctags = Tags::empty();
            ctags.insert("highway", cross_highway);
            if cross_highway == "primary" {
                ctags.insert("lanes", "2");
            }
            for (a, b, pts) in [
                (in_, ic, vec![Pt2D::new(30.0, 0.0), Pt2D::new(30.0, 26.0)]),
                (ic, is_, vec![Pt2D::new(30.0, 34.0), Pt2D::new(30.0, 60.0)]),
            ] {
                let rid = net.next_road_id();
                net.insert_road(Road::new(
                    rid,
                    Vec::new(),
                    a,
                    b,
                    PolyLine::must_new(pts),
                    ctags.clone(),
                    &MapConfig::default(),
                ));
            }
            net
        };

        // 1. Vehicular crossing at CloseUp3D emits gate housing + raised red/white barrier arm
        let veh_net = build_crossing("primary");
        let veh_feats = veh_net
            .railway_features(&Filter::All, &RailwayRenderOptions::world_3d())
            .unwrap();
        let veh_types: Vec<_> = veh_feats
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(veh_types.contains(&"rail crossing gate box"));
        assert!(veh_types.contains(&"rail crossing barrier"));
        assert!(veh_types.contains(&"rail crossing barrier stripe"));
        assert!(!veh_types.contains(&"rail crossing bollard"));

        // 2. Pedestrian crossing at CloseUp3D emits safety bollards, yellow reflector caps, and
        // approach guardrails (and no vehicular signal masts or barrier arms).
        let ped_net = build_crossing("footway");
        let ped_feats = ped_net
            .railway_features(&Filter::All, &RailwayRenderOptions::world_3d())
            .unwrap();
        let ped_types: Vec<_> = ped_feats
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(ped_types.contains(&"rail crossing tactile"));
        assert!(ped_types.contains(&"rail crossing bollard"));
        assert!(ped_types.contains(&"rail crossing bollard cap"));
        assert!(ped_types.contains(&"rail crossing guardrail"));
        assert!(!ped_types.contains(&"rail crossing barrier"));

        // Disabling draw_crossing_posts cleanly suppresses pedestrian bollards & guardrails too
        let mut no_posts = RailwayRenderOptions::world_3d();
        no_posts.draw_crossing_posts = false;
        let ped_no_posts = ped_net.railway_features(&Filter::All, &no_posts).unwrap();
        assert!(!ped_no_posts
            .iter()
            .any(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail crossing bollard")));
    }

    #[test]
    fn test_wayside_turnout_signals_and_platform_kiosks() {
        // 1. 3-arm pure-rail switch emits 5-part wayside color-light signal at CloseUp3D only
        let mut net = StreetNetwork::blank();
        let i0 = net.insert_intersection(
            Vec::new(),
            Pt2D::new(0.0, 20.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let isw = net.insert_intersection(
            Vec::new(),
            Pt2D::new(30.0, 20.0),
            IntersectionKind::Intersection,
            IntersectionControl::Uncontrolled,
        );
        let i1 = net.insert_intersection(
            Vec::new(),
            Pt2D::new(65.0, 20.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let i2 = net.insert_intersection(
            Vec::new(),
            Pt2D::new(65.0, 32.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let mut rtags = Tags::empty();
        rtags.insert("railway", "rail");
        for (a, b, pts) in [
            (i0, isw, vec![Pt2D::new(0.0, 20.0), Pt2D::new(26.0, 20.0)]),
            (isw, i1, vec![Pt2D::new(34.0, 20.0), Pt2D::new(65.0, 20.0)]),
            (isw, i2, vec![Pt2D::new(34.0, 21.5), Pt2D::new(65.0, 32.0)]),
        ] {
            let rid = net.next_road_id();
            net.insert_road(Road::new(
                rid,
                Vec::new(),
                a,
                b,
                PolyLine::must_new(pts),
                rtags.clone(),
                &MapConfig::default(),
            ));
        }

        // Also add a 40m light-rail boarding platform to verify windscreens + fare kiosks/screens
        let p0 = net.insert_intersection(
            Vec::new(),
            Pt2D::new(10.0, 5.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let p1 = net.insert_intersection(
            Vec::new(),
            Pt2D::new(50.0, 5.0),
            IntersectionKind::Terminus,
            IntersectionControl::Uncontrolled,
        );
        let mut ptags = Tags::empty();
        ptags.insert("railway", "platform");
        ptags.insert("light_rail", "yes");
        let pid = net.next_road_id();
        net.insert_road(Road::new(
            pid,
            Vec::new(),
            p0,
            p1,
            PolyLine::must_new(vec![Pt2D::new(10.0, 5.0), Pt2D::new(50.0, 5.0)]),
            ptags,
            &MapConfig::default(),
        ));

        let feats_3d = net
            .railway_features(&Filter::All, &RailwayRenderOptions::world_3d())
            .unwrap();
        let types_3d: Vec<_> = feats_3d
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        for expected in [
            "rail signal base",
            "rail signal post",
            "rail signal head",
            "rail signal green",
            "rail signal aspect",
            "rail platform windscreen",
            "rail platform kiosk",
            "rail platform screen",
        ] {
            assert!(
                types_3d.contains(&expected),
                "CloseUp3D should emit {expected}, got: {types_3d:?}"
            );
        }

        // High LOD must NOT emit CloseUp3D-only signals, windscreens, or kiosks
        let feats_high = net
            .railway_features(&Filter::All, &RailwayRenderOptions::for_lod(RailwayLod::High))
            .unwrap();
        let types_high: Vec<_> = feats_high
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(!types_high.contains(&"rail signal green"));
        assert!(!types_high.contains(&"rail platform windscreen"));
        assert!(!types_high.contains(&"rail platform kiosk"));
    }

    #[test]
    fn test_viaduct_handrails_posts_and_cable_troughs() {
        let mut tags = Tags::empty();
        tags.insert("railway", "rail");
        tags.insert("bridge", "viaduct");
        tags.insert("layer", "1");
        let net = make_single_road_network(tags, 40.0);

        let feats_3d = net
            .railway_features(&Filter::All, &RailwayRenderOptions::world_3d())
            .unwrap();
        let types_3d: Vec<_> = feats_3d
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        for expected in [
            "rail bridge parapet",
            "rail bridge pilaster",
            "rail bridge post",
            "rail bridge handrail",
            "rail cable trough",
        ] {
            assert!(
                types_3d.contains(&expected),
                "CloseUp3D viaduct should emit {expected}, got: {types_3d:?}"
            );
        }

        // Even with draw_bridge_parapets enabled at High LOD, CloseUp3D-only handrails, posts, and
        // cable troughs must stay suppressed.
        let mut high_opts = RailwayRenderOptions::for_lod(RailwayLod::High);
        high_opts.draw_bridge_parapets = true;
        let feats_high = net.railway_features(&Filter::All, &high_opts).unwrap();
        let types_high: Vec<_> = feats_high
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(types_high.contains(&"rail bridge parapet"));
        assert!(!types_high.contains(&"rail bridge handrail"));
        assert!(!types_high.contains(&"rail bridge post"));
        assert!(!types_high.contains(&"rail cable trough"));
    }

    #[test]
    fn test_catenary_droppers_insulators_and_unified_ballast() {
        // Two parallel electrified ballasted tracks 4.6 m apart (leaving a 0.6 m gap before fusion)
        let mut net = StreetNetwork::blank();
        let mut bounds = GPSBounds::new();
        bounds.update(LonLat::new(-122.34, 47.62));
        bounds.update(LonLat::new(-122.33, 47.63));
        net.gps_bounds = bounds;
        let mut tags = Tags::empty();
        tags.insert("railway", "rail");
        tags.insert("electrified", "contact_line");
        for y in [0.0, 4.6] {
            let a = net.insert_intersection(
                Vec::new(),
                Pt2D::new(0.0, y),
                IntersectionKind::Terminus,
                IntersectionControl::Uncontrolled,
            );
            let b = net.insert_intersection(
                Vec::new(),
                Pt2D::new(50.0, y),
                IntersectionKind::Terminus,
                IntersectionControl::Uncontrolled,
            );
            let rid = net.next_road_id();
            net.insert_road(Road::new(
                rid,
                Vec::new(),
                a,
                b,
                PolyLine::must_new(vec![Pt2D::new(0.0, y), Pt2D::new(50.0, y)]),
                tags.clone(),
                &MapConfig::default(),
            ));
        }

        let feats_3d = net
            .railway_features(&Filter::All, &RailwayRenderOptions::world_3d())
            .unwrap();
        let types_3d: Vec<_> = feats_3d
            .iter()
            .filter_map(|f| f.property("type").and_then(|v| v.as_str()))
            .collect();
        assert!(types_3d.contains(&"catenary dropper"));
        assert!(types_3d.contains(&"catenary insulator"));

        // Verify unified ballast spans the 4.0 m inter-track gap (width > single-track 3.6 m)
        let mut ununified_opts = RailwayRenderOptions::for_lod(RailwayLod::High);
        ununified_opts.unify_parallel_corridors = false;
        let feats_un = net.railway_features(&Filter::All, &ununified_opts).unwrap();
        let feats_uni = net
            .railway_features(&Filter::All, &RailwayRenderOptions::for_lod(RailwayLod::High))
            .unwrap();

        let ballast_lat_span = |feats: &[geojson::Feature]| -> f64 {
            let f = feats
                .iter()
                .find(|f| f.property("type").and_then(|v| v.as_str()) == Some("rail ballast"))
                .unwrap();
            let geojson::Value::Polygon(rings) = &f.geometry.as_ref().unwrap().value else {
                panic!("expected Polygon");
            };
            let min_lat = rings[0].iter().map(|p| p[1]).fold(f64::INFINITY, f64::min);
            let max_lat = rings[0].iter().map(|p| p[1]).fold(f64::NEG_INFINITY, f64::max);
            max_lat - min_lat
        };
        assert!(
            ballast_lat_span(&feats_uni) > ballast_lat_span(&feats_un) * 1.05,
            "Unified parallel ballast should widen across the shared interior cess"
        );

        // High LOD with draw_catenary must NOT emit CloseUp3D-only droppers or insulators
        let mut high_cat = RailwayRenderOptions::for_lod(RailwayLod::High);
        high_cat.draw_catenary = true;
        let feats_hcat = net.railway_features(&Filter::All, &high_cat).unwrap();
        assert!(!feats_hcat.iter().any(|f| matches!(
            f.property("type").and_then(|v| v.as_str()),
            Some("catenary dropper" | "catenary insulator")
        )));
    }
}
