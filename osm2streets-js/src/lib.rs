use std::collections::{BTreeMap, BTreeSet};
use std::sync::Once;

use abstutil::{Tags, Timer};
use chrono::NaiveDateTime;
use geom::{Distance, LonLat, PolyLine, Polygon};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

use osm2streets::{
    osm, CartographicPattern, DebugStreets, DrivingSide, Filter, IntersectionID, LaneID, MapConfig,
    MarkingStyle, Placement, RailwayLod, RailwayRenderOptions, RailwayStyle, RoadID, RoadSideID,
    SideOfRoad, Sidepath, StreetNetwork, Transformation,
};

static SETUP_LOGGER: Once = Once::new();

fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize)]
pub struct ImportOptions {
    debug_each_step: bool,
    dual_carriageway_experiment: bool,
    sidepath_zipping_experiment: bool,
    inferred_sidewalks: bool,
    inferred_kerbs: bool,
    date_time: Option<NaiveDateTime>,
    override_driving_side: String,
    #[serde(default = "default_true")]
    include_railroads: bool,
    #[serde(default)]
    include_trams: bool,
    #[serde(default)]
    include_subways: bool,
    #[serde(default)]
    include_other_railways: bool,
    #[serde(default = "default_true")]
    include_underground_railways: bool,
    #[serde(default)]
    tidy_seam_polygons: bool,
}

#[wasm_bindgen]
pub struct JsStreetNetwork {
    inner: StreetNetwork,
    ways: BTreeMap<osm::WayID, streets_reader::osm_reader::Way>,
    seam_sidewalks: Vec<(RoadID, Polygon)>,
}

#[wasm_bindgen]
impl JsStreetNetwork {
    // TODO clip_pts_geojson should be Option. Empty means None.
    #[wasm_bindgen(constructor)]
    pub fn new(
        osm_input: &[u8],
        clip_pts_geojson: &str,
        input: JsValue,
    ) -> Result<JsStreetNetwork, JsValue> {
        SETUP_LOGGER.call_once(|| console_log::init_with_level(log::Level::Info).unwrap());
        // Panics shouldn't happen, but if they do, console.log them.
        console_error_panic_hook::set_once();

        let input: ImportOptions = serde_wasm_bindgen::from_value(input)?;

        let clip_pts = if clip_pts_geojson.is_empty() {
            None
        } else {
            let mut list =
                LonLat::parse_geojson_polygons(clip_pts_geojson.to_string()).map_err(err_to_js)?;
            if list.len() != 1 {
                return Err(JsValue::from_str(&format!(
                    "{clip_pts_geojson} doesn't contain exactly one polygon"
                )));
            }
            Some(list.pop().unwrap().0)
        };

        let mut cfg = MapConfig::default();
        cfg.inferred_sidewalks = input.inferred_sidewalks;
        cfg.inferred_kerbs = input.inferred_kerbs;
        cfg.include_railroads = input.include_railroads;
        cfg.include_trams = input.include_trams;
        cfg.include_subways = input.include_subways;
        cfg.include_other_railways = input.include_other_railways;
        cfg.include_underground_railways = input.include_underground_railways;
        cfg.date_time = input.date_time;
        cfg.override_driving_side = match input.override_driving_side.as_str() {
            "" => None,
            "Left" => Some(DrivingSide::Left),
            "Right" => Some(DrivingSide::Right),
            x => {
                return Err(JsValue::from_str(&format!(
                    "Unknown override_driving_side = {x}"
                )));
            }
        };

        let mut timer = Timer::throwaway();
        let (mut street_network, doc) =
            streets_reader::osm_to_street_network(osm_input, clip_pts, cfg, &mut timer)
                .map_err(err_to_js)?;
        let mut transformations = Transformation::standard_for_clipped_areas();
        if input.dual_carriageway_experiment {
            // Collapsing short roads tries to touch "bridges," making debugging harder
            transformations.retain(|t| !matches!(t, Transformation::CollapseShortRoads));
            transformations.push(Transformation::MergeDualCarriageways);
        }
        if input.sidepath_zipping_experiment {
            transformations.push(Transformation::ZipSidepaths);
            transformations.push(Transformation::CollapseDegenerateIntersections);
        }
        if input.debug_each_step {
            street_network.apply_transformations_stepwise_debugging(transformations, &mut timer);
        } else {
            street_network.apply_transformations(transformations, &mut timer);
        }

        let seam_sidewalks = if input.tidy_seam_polygons {
            street_network.tidy_seam_polygons()
        } else {
            Vec::new()
        };

        Ok(Self {
            inner: street_network,
            ways: doc.ways,
            seam_sidewalks,
        })
    }
    #[wasm_bindgen(js_name = toGeojsonPlain)]
    pub fn to_geojson_plain(&self) -> String {
        self.inner.to_geojson(&Filter::All).unwrap()
    }

    #[wasm_bindgen(js_name = toLanePolygonsGeojson)]
    pub fn to_lane_polygons_geojson(&self) -> String {
        if self.seam_sidewalks.is_empty() {
            self.inner.to_lane_polygons_geojson(&Filter::All).unwrap()
        } else {
            self.inner
                .to_lane_polygons_geojson_with_sidewalks(&Filter::All, &self.seam_sidewalks)
                .unwrap()
        }
    }

    #[wasm_bindgen(js_name = toLaneMarkingsGeojson)]
    pub fn to_lane_markings_geojson(&self) -> String {
        self.inner.to_lane_markings_geojson(&Filter::All).unwrap()
    }

    #[wasm_bindgen(js_name = toLaneMarkingsGeojsonStyled)]
    pub fn to_lane_markings_geojson_styled(&self, style: JsValue) -> Result<String, JsValue> {
        let style = parse_marking_style(style)?;
        self.inner
            .to_lane_markings_geojson_styled(&Filter::All, &style)
            .map_err(err_to_js)
    }

    #[wasm_bindgen(js_name = toIntersectionMarkingsGeojson)]
    pub fn to_intersection_markings_geojson(&self) -> String {
        self.inner
            .to_intersection_markings_geojson(&Filter::All)
            .unwrap()
    }

    #[wasm_bindgen(js_name = toIntersectionMarkingsGeojsonStyled)]
    pub fn to_intersection_markings_geojson_styled(
        &self,
        style: JsValue,
        connect_seams: bool,
    ) -> Result<String, JsValue> {
        let style = parse_marking_style(style)?;
        self.inner
            .to_intersection_markings_geojson_styled(&Filter::All, &style, connect_seams)
            .map_err(err_to_js)
    }

    #[wasm_bindgen(js_name = toRailwaysGeojson)]
    pub fn to_railways_geojson(&self, options: JsValue) -> Result<String, JsValue> {
        let opts: RailwayRenderOptions = if options.is_undefined() || options.is_null() {
            RailwayRenderOptions::default()
        } else {
            serde_wasm_bindgen::from_value(options)?
        };
        self.inner
            .to_railways_geojson(&Filter::All, &opts)
            .map_err(err_to_js)
    }
}

fn parse_marking_style(style: JsValue) -> Result<MarkingStyle, JsValue> {
    if style.is_undefined() || style.is_null() {
        return Ok(MarkingStyle::default());
    }
    if let Some(preset) = style.as_string() {
        return marking_style_preset(&preset);
    }
    serde_wasm_bindgen::from_value(style).map_err(Into::into)
}

fn marking_style_preset(preset: &str) -> Result<MarkingStyle, JsValue> {
    match preset.to_ascii_lowercase().as_str() {
        "classic" | "default" => Ok(MarkingStyle::default()),
        "us" | "us_mutcd" | "mutcd" | "north_america" => Ok(MarkingStyle::us_mutcd()),
        "eu" | "europe" | "european" | "vienna" => Ok(MarkingStyle::european()),
        other => Err(JsValue::from_str(&format!(
            "Unknown MarkingStyle preset = {other} (expected classic, us_mutcd, or european)"
        ))),
    }
}

#[wasm_bindgen(js_name = markingStyleForPreset)]
pub fn marking_style_for_preset(preset: &str) -> Result<JsValue, JsValue> {
    let style = marking_style_preset(preset)?;
    serde_wasm_bindgen::to_value(&style).map_err(err_to_js)
}

fn parse_railway_lod(lod: &str) -> Result<RailwayLod, JsValue> {
    match lod.to_ascii_lowercase().as_str() {
        "low" => Ok(RailwayLod::Low),
        "medium" | "med" => Ok(RailwayLod::Medium),
        "high" => Ok(RailwayLod::High),
        "closeup_3d" | "closeup3d" | "3d" | "world_3d" => Ok(RailwayLod::CloseUp3D),
        other => Err(JsValue::from_str(&format!(
            "Unknown RailwayLod = {other} (expected Low, Medium, High, or CloseUp3D)"
        ))),
    }
}

#[wasm_bindgen(js_name = railwayRenderOptionsForLod)]
pub fn railway_render_options_for_lod(lod: &str) -> Result<JsValue, JsValue> {
    let lod = parse_railway_lod(lod)?;
    serde_wasm_bindgen::to_value(&RailwayRenderOptions::for_lod(lod)).map_err(err_to_js)
}

#[wasm_bindgen(js_name = railwayRenderOptionsForStyleAndLod)]
pub fn railway_render_options_for_style_and_lod(style: &str, lod: &str) -> Result<JsValue, JsValue> {
    let lod = parse_railway_lod(lod)?;
    let mut opts = match style.to_ascii_lowercase().as_str() {
        "realistic" => RailwayRenderOptions::for_style_and_lod(RailwayStyle::Realistic, lod),
        "world_3d" | "closeup_3d" | "closeup3d" => RailwayRenderOptions::world_3d(),
        "cartographic" | "cartographic_dash" | "dash" => {
            RailwayRenderOptions::cartographic(lod)
        }
        "cartographic_ticks" | "ticks" => {
            let mut o = RailwayRenderOptions::cartographic(lod);
            o.cartographic_pattern = CartographicPattern::CrossTicks;
            o
        }
        "transit_map" | "transit" => RailwayRenderOptions::transit_map(lod),
        other => {
            return Err(JsValue::from_str(&format!(
                "Unknown RailwayStyle = {other} (expected Realistic, Cartographic, CartographicTicks, TransitMap, or World3D)"
            )));
        }
    };
    if matches!(
        style.to_ascii_lowercase().as_str(),
        "world_3d" | "closeup_3d" | "closeup3d"
    ) {
        opts.lod = RailwayLod::CloseUp3D;
    }
    serde_wasm_bindgen::to_value(&opts).map_err(err_to_js)
}

#[wasm_bindgen]
impl JsStreetNetwork {

    #[wasm_bindgen(js_name = getDebugSteps)]
    pub fn get_debug_steps(&self) -> Vec<JsValue> {
        self.inner
            .debug_steps
            .iter()
            .map(|x| JsValue::from(JsDebugStreets { inner: x.clone() }))
            .collect()
    }

    #[wasm_bindgen(js_name = debugClockwiseOrderingGeojson)]
    pub fn debug_clockwise_ordering_geojson(&self) -> String {
        self.inner
            .debug_clockwise_ordering_geojson(&Filter::All)
            .unwrap()
    }

    // TODO Can we take Filter as input here?
    #[wasm_bindgen(js_name = debugClockwiseOrderingForIntersectionGeojson)]
    pub fn debug_clockwise_ordering_for_intersection_geojson(&self, intersection: usize) -> String {
        let mut intersections = BTreeSet::new();
        intersections.insert(IntersectionID(intersection));
        self.inner
            .debug_clockwise_ordering_geojson(&Filter::Filtered(BTreeSet::new(), intersections))
            .unwrap()
    }

    #[wasm_bindgen(js_name = debugMovementsFromLaneGeojson)]
    pub fn debug_movements_from_lane_geojson(&self, road: usize, index: usize) -> String {
        self.inner
            .debug_movements_from_lane_geojson(LaneID {
                road: RoadID(road),
                index,
            })
            .unwrap()
    }

    #[wasm_bindgen(js_name = debugRoadsConnectedToIntersectionGeojson)]
    pub fn debug_roads_connected_to_intersection_geojson(&self, i: usize) -> String {
        let mut polygons = Vec::new();
        for r in &self.inner.intersections[&IntersectionID(i)].roads {
            let road = &self.inner.roads[r];
            polygons.push(
                road.center_line
                    .make_polygons(road.total_width())
                    .to_geojson(Some(&self.inner.gps_bounds)),
            );
        }
        serde_json::to_string_pretty(&geom::geometries_to_geojson(polygons)).unwrap()
    }

    // TODO I think https://github.com/cloudflare/serde-wasm-bindgen would let us just return a
    // HashMap
    #[wasm_bindgen(js_name = getOsmTagsForWay)]
    pub fn get_osm_tags_for_way(&self, id: i64) -> Result<String, JsValue> {
        if let Some(ref way) = self.ways.get(&osm::WayID(id)) {
            Ok(serde_json::to_string_pretty(&way.tags).unwrap())
        } else {
            Err(JsValue::from_str(&format!("unknown way {id}")))
        }
    }

    /// Returns the entire StreetNetwork as JSON. The API doesn't have guarantees about backwards
    /// compatibility.
    #[wasm_bindgen(js_name = toJson)]
    pub fn to_json(&self) -> String {
        serde_json::to_string_pretty(&self.inner).unwrap()
    }

    /// Returns a GeoJSON Polygon showing a wide buffer around the way's original geometry
    #[wasm_bindgen(js_name = getGeometryForWay)]
    pub fn get_geometry_for_way(&self, id: i64) -> String {
        let id = osm::WayID(id);

        // The lanes, and thus width, will be the same for every road belonging to the way
        let width = self
            .inner
            .roads
            .values()
            .find(|r| r.from_osm_way(id))
            .map(|r| r.total_width())
            .unwrap();

        let polyline = PolyLine::unchecked_new(self.ways[&id].pts.clone());

        // Show a wide buffer around the way
        let mut polygon = polyline.make_polygons(1.5 * width);

        // "Cut out" one or more chevrons from the polygon to indicate the direction
        let num_chevrons = std::cmp::max(
            1,
            (polyline.length() / Distance::meters(50.0)).floor() as i64,
        );
        let chevrons = (1..=num_chevrons)
            .map(|i| {
                let (top_pt, angle) = polyline
                    // chevrons are uniformly spread along the polyline
                    .dist_along((i as f64 / (num_chevrons as f64 + 1.0)) * polyline.length())
                    .unwrap();
                PolyLine::must_new(vec![
                    top_pt.project_away(width / 2.0, angle.rotate_degs(135.0)),
                    top_pt,
                    top_pt.project_away(width / 2.0, angle.rotate_degs(-135.0)),
                ])
                .make_polygons(width * 0.2)
            })
            .collect::<Vec<Polygon>>();

        chevrons
            .iter()
            .for_each(|c| polygon = polygon.difference(c).unwrap()[0].clone());

        serde_json::to_string_pretty(&polygon.to_geojson(Some(&self.inner.gps_bounds))).unwrap()
    }

    /// Returns the XML string representing a way. Any OSM tags changed via
    /// `overwrite_osm_tags_for_way` are reflected.
    #[wasm_bindgen(js_name = wayToXml)]
    pub fn way_to_xml(&self, id: i64) -> Result<String, JsValue> {
        let Some(ref way) = self.ways.get(&osm::WayID(id)) else {
            return Err(JsValue::from_str(&format!("unknown way {id}")));
        };

        let mut out = format!(r#"<way id="{id}""#);
        if let Some(version) = way.version {
            out.push_str(&format!(r#" version="{version}""#));
        }
        out.push_str(">\n");
        for node in &way.nodes {
            out.push_str(&format!(r#"  <nd ref="{}"/>"#, node.0));
            out.push('\n');
        }
        for (k, v) in way.tags.inner() {
            out.push_str(&format!(r#"  <tag k="{k}" v="{v}"/>"#));
            out.push('\n');
        }
        out.push_str("</way>");
        Ok(out)
    }

    #[wasm_bindgen(js_name = findBlock)]
    pub fn find_block(&self, road: usize, left: bool, sidewalks: bool) -> Result<String, JsValue> {
        self.inner
            .find_block(
                RoadSideID {
                    road: RoadID(road),
                    side: if left {
                        SideOfRoad::Left
                    } else {
                        SideOfRoad::Right
                    },
                },
                sidewalks,
            )
            .map_err(err_to_js)?
            .render_polygon(&self.inner)
            .map_err(err_to_js)
    }

    #[wasm_bindgen(js_name = findAllBlocks)]
    pub fn find_all_blocks(&self, sidewalks: bool) -> String {
        self.inner.find_all_blocks(sidewalks).unwrap()
    }
}

// Mutations
#[wasm_bindgen]
impl JsStreetNetwork {
    /// Modifies all affected roads
    #[wasm_bindgen(js_name = overwriteOsmTagsForWay)]
    pub fn overwrite_osm_tags_for_way(&mut self, id: i64, tags: String) {
        let id = osm::WayID(id);
        let tags: Tags = serde_json::from_slice(tags.as_bytes()).unwrap();

        let mut intersections = BTreeSet::new();
        for road in self.inner.roads.values_mut() {
            if road.from_osm_way(id) {
                // Repeat some of the work in Road::new

                // TODO This could panic, for example if the user removes the highway tag
                road.lane_specs_ltr = osm2streets::get_lane_specs_ltr(&tags, &self.inner.config);
                intersections.extend(road.endpoints());

                // Silently fail
                if let Ok(p) = Placement::parse(&tags) {
                    road.reference_line_placement = p;
                }

                road.update_center_line(self.inner.config.driving_side);
            }
        }
        for i in intersections {
            self.inner.update_i(i);
        }

        self.ways.get_mut(&id).unwrap().tags = tags;
    }

    #[wasm_bindgen(js_name = collapseShortRoad)]
    pub fn collapse_short_road(&mut self, road: usize) {
        // TODO Handle errors how?
        self.inner.collapse_short_road(RoadID(road)).unwrap()
    }

    #[wasm_bindgen(js_name = collapseIntersection)]
    pub fn collapse_intersection(&mut self, intersection: usize) {
        let i = IntersectionID(intersection);
        if self.inner.intersections[&i].roads.len() == 2 {
            self.inner.collapse_intersection(i);
        }
    }

    #[wasm_bindgen(js_name = zipSidepath)]
    pub fn zip_sidepath(&mut self, road: usize) {
        if let Some(sidepath) = Sidepath::new(&self.inner, RoadID(road)) {
            sidepath.zip(&mut self.inner);
        }
    }
}

#[wasm_bindgen]
pub struct JsDebugStreets {
    inner: DebugStreets,
}

#[wasm_bindgen]
impl JsDebugStreets {
    // TODO Can we borrow?
    #[wasm_bindgen(js_name = getLabel)]
    pub fn get_label(&self) -> String {
        self.inner.label.clone()
    }

    #[wasm_bindgen(js_name = getNetwork)]
    pub fn get_network(&self) -> JsValue {
        JsValue::from(JsStreetNetwork {
            inner: self.inner.streets.clone(),
            ways: BTreeMap::new(),
            seam_sidewalks: Vec::new(),
        })
    }

    #[wasm_bindgen(js_name = toDebugGeojson)]
    pub fn to_debug_geojson(&self) -> Option<String> {
        self.inner.to_debug_geojson()
    }
}

fn err_to_js<E: std::fmt::Display>(err: E) -> JsValue {
    JsValue::from_str(&err.to_string())
}
