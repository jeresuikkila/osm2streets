use anyhow::Result;
use geojson::Feature;
use geom::{Angle, ArrowCap, Distance, Line, PolyLine, Polygon, Pt2D, Ring};
use serde::{Deserialize, Serialize};

use super::{serialize_features, Filter};
use crate::{
    BufferType, Direction, DrivingSide, LaneSpec, LaneType, ParkingType, Road, StreetNetwork,
};
use osm2lanes::TurnDirection;

/// How lane markings look. `Default` is osm2streets' classic look; every length is in metres.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct MarkingStyle {
    /// Between lanes of opposite directions.
    pub centre_line: LineStyle,
    /// Between driving lanes of the same direction.
    pub lane_separator: LineStyle,
    /// Between a bus lane and a driving lane of the same direction (two bus lanes side by side have a lane
    /// separator between them where this is drawn).
    pub bus_lane_line: LineStyle,
    pub arrows: ArrowStyle,
    pub stop_line_width: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct LineStyle {
    pub pattern: LinePattern,
    pub width: f64,
    pub dash: f64,
    pub gap: f64,
    /// The gap between the two lines of a double line.
    pub spacing: f64,
}

impl Default for LineStyle {
    fn default() -> Self {
        LineStyle {
            pattern: LinePattern::Dashed,
            width: 0.25,
            dash: 1.0,
            gap: 1.5,
            spacing: 0.2,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum LinePattern {
    None,
    Solid,
    Dashed,
    DoubleSolid,
    /// Solid on the left of the road's direction, dashed on its right.
    SolidDashed,
    /// Dashed on the left of the road's direction, solid on its right.
    DashedSolid,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ArrowStyle {
    pub placement: ArrowPlacement,
    /// `Interval`: an arrow every `interval`, none closer than `ends` to a lane's ends.
    pub interval: f64,
    pub ends: f64,
    pub length: f64,
    /// A filled arrow, or (classic) its outline.
    pub solid: bool,
    /// `StopLine` arrows drawn as painted (a narrow stem, a long head, turns bending round on a curve, as the US
    /// MUTCD and most road authorities draw them): the stem's width; 0 for osm2streets' classic shape.
    pub stem_width: f64,
    /// The painted arrow's head: its width and length.
    pub head_width: f64,
    pub head_length: f64,
}

impl Default for ArrowStyle {
    fn default() -> Self {
        ArrowStyle {
            placement: ArrowPlacement::Interval,
            interval: 20.0,
            ends: 5.0,
            length: 1.75,
            solid: false,
            stem_width: 0.0,
            head_width: 0.0,
            head_length: 0.0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ArrowPlacement {
    None,
    /// Through arrows along every travel lane.
    Interval,
    /// One arrow per lane before its end, showing the lane's `turn:lanes` (lanes without turn tags get none).
    StopLine,
}

impl Default for MarkingStyle {
    fn default() -> Self {
        MarkingStyle {
            centre_line: LineStyle {
                pattern: LinePattern::Dashed,
                width: 0.25,
                dash: 2.0,
                gap: 1.0,
                spacing: 0.2,
            },
            lane_separator: LineStyle::default(),
            bus_lane_line: LineStyle {
                pattern: LinePattern::None,
                width: 0.2,
                dash: 1.0,
                gap: 1.5,
                spacing: 0.2,
            },
            arrows: ArrowStyle::default(),
            stop_line_width: 0.5,
        }
    }
}

impl MarkingStyle {
    /// North American (MUTCD) street paint preset: double-solid centre line, 3 m / 9 m lane
    /// dashes, solid bus lane separator, and curved painted multi-head turn arrows before stop lines.
    pub fn us_mutcd() -> Self {
        MarkingStyle {
            centre_line: LineStyle {
                pattern: LinePattern::DoubleSolid,
                width: 0.15,
                dash: 3.0,
                gap: 9.0,
                spacing: 0.15,
            },
            lane_separator: LineStyle {
                pattern: LinePattern::Dashed,
                width: 0.15,
                dash: 3.0,
                gap: 9.0,
                spacing: 0.15,
            },
            bus_lane_line: LineStyle {
                pattern: LinePattern::Solid,
                width: 0.2,
                dash: 1.0,
                gap: 1.5,
                spacing: 0.15,
            },
            arrows: ArrowStyle {
                placement: ArrowPlacement::StopLine,
                interval: 20.0,
                ends: 5.0,
                length: 3.0,
                solid: true,
                stem_width: 0.22,
                head_width: 0.95,
                head_length: 1.1,
            },
            stop_line_width: 0.5,
        }
    }

    /// European (Vienna Convention) street paint preset: single solid centre line, 3 m / 6 m lane
    /// dashes, wide solid bus lane line, and curved painted turn arrows before stop lines.
    pub fn european() -> Self {
        MarkingStyle {
            centre_line: LineStyle {
                pattern: LinePattern::Solid,
                width: 0.15,
                dash: 3.0,
                gap: 6.0,
                spacing: 0.15,
            },
            lane_separator: LineStyle {
                pattern: LinePattern::Dashed,
                width: 0.15,
                dash: 3.0,
                gap: 6.0,
                spacing: 0.15,
            },
            bus_lane_line: LineStyle {
                pattern: LinePattern::Solid,
                width: 0.25,
                dash: 1.0,
                gap: 1.0,
                spacing: 0.15,
            },
            arrows: ArrowStyle {
                placement: ArrowPlacement::StopLine,
                interval: 20.0,
                ends: 5.0,
                length: 3.5,
                solid: true,
                stem_width: 0.22,
                head_width: 0.9,
                head_length: 1.2,
            },
            stop_line_width: 0.5,
        }
    }

    /// The line between two lanes of the same direction, and its marking type.
    pub(crate) fn between(&self, a: LaneType, b: LaneType) -> Option<(&'static str, &LineStyle)> {
        match (a, b) {
            (LaneType::Driving, LaneType::Driving) => {
                Some(("lane separator", &self.lane_separator))
            }
            (LaneType::Bus, LaneType::Bus) if self.bus_lane_line.pattern != LinePattern::None => {
                Some(("lane separator", &self.lane_separator))
            }
            (LaneType::Bus, LaneType::Driving) | (LaneType::Driving, LaneType::Bus) => {
                Some(("bus lane line", &self.bus_lane_line))
            }
            _ => None,
        }
    }
}

impl LineStyle {
    /// The paint along `line` (the boundary between two lanes, in the road's direction).
    fn draw(&self, line: &PolyLine) -> Result<Vec<Polygon>> {
        let m = Distance::meters;
        let (w, off) = (m(self.width), m((self.spacing + self.width) / 2.0));
        let solid = |l: &PolyLine| vec![l.make_polygons(w)];
        let dashed = |l: &PolyLine| l.dashed_lines(w, m(self.dash), m(self.gap));
        Ok(match self.pattern {
            LinePattern::None => Vec::new(),
            LinePattern::Solid => solid(line),
            LinePattern::Dashed => dashed(line),
            LinePattern::DoubleSolid => {
                let mut v = solid(&line.shift_left(off)?);
                v.extend(solid(&line.shift_right(off)?));
                v
            }
            LinePattern::SolidDashed => {
                let mut v = solid(&line.shift_left(off)?);
                v.extend(dashed(&line.shift_right(off)?));
                v
            }
            LinePattern::DashedSolid => {
                let mut v = dashed(&line.shift_left(off)?);
                v.extend(solid(&line.shift_right(off)?));
                v
            }
        })
    }
}

/// Whether a centre line is painted between two neighbouring lanes of different directions: only between two lanes of
/// moving traffic.
pub(super) fn centre_line_between(a: LaneType, b: LaneType) -> bool {
    let traffic = |lt| {
        matches!(
            lt,
            LaneType::Driving | LaneType::Bus | LaneType::Biking | LaneType::SharedLeftTurn
        )
    };
    traffic(a) && traffic(b)
}

impl StreetNetwork {
    /// Generate polygons representing lane markings, with a property indicating type.
    pub fn to_lane_markings_geojson(&self, filter: &Filter) -> Result<String> {
        serialize_features(self.lane_marking_features(filter)?)
    }

    /// Generate GeoJSON polygons representing lane markings in a given [`MarkingStyle`].
    pub fn to_lane_markings_geojson_styled(
        &self,
        filter: &Filter,
        style: &MarkingStyle,
    ) -> Result<String> {
        serialize_features(self.lane_marking_features_styled(filter, style)?)
    }

    /// The features of [`Self::to_lane_markings_geojson`].
    pub fn lane_marking_features(&self, filter: &Filter) -> Result<Vec<Feature>> {
        self.lane_marking_features_styled(filter, &MarkingStyle::default())
    }

    /// [`Self::lane_marking_features`] in a given style.
    pub fn lane_marking_features_styled(
        &self,
        filter: &Filter,
        style: &MarkingStyle,
    ) -> Result<Vec<Feature>> {
        // TODO Split this up!
        let gps_bounds = Some(&self.gps_bounds);
        let mut features = Vec::new();

        for road in filter.roads(self) {
            let first = features.len();
            // Always oriented in the direction of the road
            let mut lane_centers = road.get_lane_center_lines();

            for (idx, pair) in road.lane_specs_ltr.windows(2).enumerate() {
                // Generate a "center line" between traffic lanes of different directions. A parking lane, a
                // buffer or a footway beside traffic going the other way (the left kerb of a one-way street, a
                // contraflow cycle track behind a kerb) has none: no road paints a centre line there.
                if pair[0].dir != pair[1].dir {
                    if !centre_line_between(pair[0].lt, pair[1].lt) {
                        continue;
                    }
                    let between = lane_centers[idx].shift_right(pair[0].width / 2.0)?;
                    // a two-way cycle track's centre line is broken, like a lane line
                    let line = if pair[0].lt == LaneType::Biking && pair[1].lt == LaneType::Biking {
                        &style.lane_separator
                    } else {
                        &style.centre_line
                    };
                    // TODO Ideally we would return a full LineString, and the caller would choose
                    // how to style these as thickened dashed lines.
                    // TODO We could also at least return a MultiPolygon here
                    for poly in line.draw(&between)? {
                        let mut f = Feature::from(poly.to_geojson(gps_bounds));
                        f.set_property("type", "center line");
                        f.set_property("layer", road.layer);
                        features.push(f);
                    }
                    continue;
                }

                // Generate a "lane separator" between driving lanes, and a "bus lane line" along a bus lane
                if let Some((kind, line)) = style.between(pair[0].lt, pair[1].lt) {
                    let between = lane_centers[idx].shift_right(pair[0].width / 2.0)?;
                    for poly in line.draw(&between)? {
                        let mut f = Feature::from(poly.to_geojson(gps_bounds));
                        f.set_property("type", kind);
                        f.set_property("layer", road.layer);
                        features.push(f);
                    }
                }
            }

            // Stop line distances are relative to the direction of the road, not the lane!
            for (lane, center) in road.lane_specs_ltr.iter().zip(lane_centers.iter()) {
                for (polygon, kind) in draw_stop_lines(lane, center, road, style.stop_line_width) {
                    let mut f = Feature::from(polygon.to_geojson(gps_bounds));
                    f.set_property("type", kind);
                    features.push(f);
                }
            }

            // Below renderings need lane centers to point in the direction of the lane
            for (lane, center) in road.lane_specs_ltr.iter().zip(lane_centers.iter_mut()) {
                if lane.dir == Direction::Backward {
                    *center = center.reversed();
                }
            }

            // Draw arrows along any travel lane
            for (lane, center) in road.lane_specs_ltr.iter().zip(lane_centers.iter()) {
                if !lane.lt.is_for_moving_vehicles() {
                    continue;
                }

                for arrow in draw_arrows(lane, center, &style.arrows, gps_bounds) {
                    let mut f = Feature::from(arrow);
                    f.set_property("type", "lane arrow");
                    f.set_property("layer", road.layer);
                    features.push(f);
                }
            }

            // Add stripes to show most buffers.
            for (lane, center) in road.lane_specs_ltr.iter().zip(lane_centers.iter()) {
                // TODO Revisit rendering for different buffer types
                if !matches!(lane.lt, LaneType::Buffer(_)) {
                    continue;
                }
                if lane.lt == LaneType::Buffer(BufferType::Curb) {
                    continue;
                }

                // Mark the sides of the lane clearly
                let thickness = Distance::meters(0.25);
                for dir in [-1.0, 1.0] {
                    let mut f = Feature::from(
                        center
                            .shift_either_direction(dir * (lane.width - thickness) / 2.0)
                            .unwrap()
                            .make_polygons(thickness)
                            .to_geojson(gps_bounds),
                    );
                    f.set_property("type", "buffer edge");
                    f.set_property("layer", road.layer);
                    features.push(f);
                }

                // Diagonal stripes along the lane
                let step_size = Distance::meters(3.0);
                let buffer_ends = Distance::meters(5.0);
                for (center, angle) in center.step_along(step_size, buffer_ends) {
                    // Extend the stripes into the side lines
                    let left =
                        center.project_away(lane.width / 2.0 + thickness, angle.rotate_degs(45.0));
                    let right = center.project_away(
                        lane.width / 2.0 + thickness,
                        angle.rotate_degs(45.0).opposite(),
                    );
                    let mut f = Feature::from(
                        Line::must_new(left, right)
                            .make_polygons(thickness)
                            .to_geojson(gps_bounds),
                    );
                    f.set_property("type", "buffer stripe");
                    f.set_property("layer", road.layer);
                    features.push(f);
                }
            }

            for (lane, center) in road.lane_specs_ltr.iter().zip(lane_centers.iter()) {
                let polygons = match lane.lt {
                    LaneType::Parking(ParkingType::Parallel) => {
                        draw_parallel_parking_lines(lane, center, self)
                    }
                    LaneType::Parking(ParkingType::Diagonal) => {
                        draw_diagonal_parking_lines(lane, center, self)
                    }
                    LaneType::Parking(ParkingType::Perpendicular) => {
                        draw_perpendicular_parking_lines(lane, center, self)
                    }
                    _ => continue,
                };
                for polygon in polygons {
                    let mut f = Feature::from(polygon.to_geojson(gps_bounds));
                    f.set_property("type", "parking hatch");
                    features.push(f);
                }
            }

            for (lane, center) in road.lane_specs_ltr.iter().zip(lane_centers.iter()) {
                if lane.lt != LaneType::Sidewalk {
                    continue;
                }
                for polygon in draw_sidewalk_lines(lane, center) {
                    let mut f = Feature::from(polygon.to_geojson(gps_bounds));
                    f.set_property("type", "sidewalk line");
                    features.push(f);
                }
            }

            for (lane, center) in road.lane_specs_ltr.iter().zip(lane_centers.iter()) {
                if lane.lt != LaneType::SharedUse && lane.lt != LaneType::Footway {
                    continue;
                }
                for polygon in draw_path_outlines(lane, center) {
                    let mut f = Feature::from(polygon.to_geojson(gps_bounds));
                    f.set_property("type", "path outline");
                    features.push(f);
                }
            }

            // Every marking knows its road and that road's layer, so a consumer can put it on the road's level
            // (bridges, overpasses) without matching geometry.
            for f in &mut features[first..] {
                f.set_property("road", road.id.0);
                f.set_property("layer", road.layer);
            }
        }

        Ok(features)
    }
}

/// The arrows painted in a travel lane (`center` points the way the lane goes).
fn draw_arrows(
    lane: &LaneSpec,
    center: &PolyLine,
    style: &ArrowStyle,
    gps: Option<&geom::GPSBounds>,
) -> Vec<geojson::Geometry> {
    let len = Distance::meters(style.length);
    let mut out = Vec::new();
    match style.placement {
        ArrowPlacement::None => {}
        ArrowPlacement::Interval => {
            let thickness = Distance::meters(0.25);
            for (pt, angle) in center.step_along(
                Distance::meters(style.interval),
                Distance::meters(style.ends),
            ) {
                let line = PolyLine::must_new(vec![
                    pt.project_away(len / 2.0, angle.opposite()),
                    pt.project_away(len / 2.0, angle),
                ]);
                out.push(arrow_shape(&line, thickness, style.solid, gps));
            }
        }
        ArrowPlacement::StopLine => {
            // Only lanes tagged with their turns: one arrow (one head per turn) ending 8 m before the lane does,
            // behind the crosswalk and the stop line.
            let back = Distance::meters(8.0);
            if lane.allowed_turns.is_empty() || center.length() < len + back + Distance::meters(2.0)
            {
                return out;
            }
            let end = center.length() - back;
            let Ok((tip, angle)) = center.dist_along(end) else {
                return out;
            };
            let base = tip.project_away(len, angle.opposite());
            if style.stem_width > 0.0 {
                let mut turns: Vec<f64> = lane
                    .allowed_turns
                    .iter()
                    .map(|turn| match turn {
                        TurnDirection::Through => 0.0,
                        TurnDirection::Left | TurnDirection::SharpLeft => -90.0,
                        TurnDirection::Right | TurnDirection::SharpRight => 90.0,
                        TurnDirection::SlightLeft | TurnDirection::MergeLeft => -45.0,
                        TurnDirection::SlightRight | TurnDirection::MergeRight => 45.0,
                        TurnDirection::Reverse => -180.0,
                    })
                    .collect();
                // through first: it draws the stem the turns branch off
                turns.sort_by(|a, b| a.abs().total_cmp(&b.abs()));
                turns.dedup();
                // one arrow with a head per turn, kept inside the lane: the heads that reach sideways shrink to fit
                // and the stem moves over so the whole arrow sits in the middle of the lane
                let (mut left, mut right) = (0.0f64, 0.0f64);
                for &degs in &turns {
                    let reach = arm_reach(degs, style);
                    if degs < 0.0 {
                        left = left.max(reach);
                    } else if degs > 0.0 {
                        right = right.max(reach);
                    } else {
                        left = left.max(style.head_width / 2.0);
                        right = right.max(style.head_width / 2.0);
                    }
                }
                let room = (lane.width.inner_meters() - 0.4).max(0.5);
                let scale = (room / (left + right)).min(1.0);
                let shift = (left - right) / 2.0 * scale;
                let base = base.project_away(
                    Distance::meters(shift.abs()),
                    angle.rotate_degs(90.0 * shift.signum()),
                );
                for (i, &degs) in turns.iter().enumerate() {
                    for p in painted_arrow(base, angle, style, degs, scale, i > 0) {
                        out.push(p.to_geojson(gps));
                    }
                }
                return out;
            }
            let thickness = Distance::meters((lane.width.inner_meters() * 0.08).clamp(0.2, 0.35));
            let knee = tip.project_away(len * 0.45, angle.opposite());
            for turn in lane.allowed_turns.iter() {
                let (degs, reach) = match turn {
                    TurnDirection::Through => (0.0, 0.0),
                    TurnDirection::Left | TurnDirection::SharpLeft => (-90.0, 0.4),
                    TurnDirection::Right | TurnDirection::SharpRight => (90.0, 0.4),
                    TurnDirection::SlightLeft | TurnDirection::MergeLeft => (-45.0, 0.45),
                    TurnDirection::SlightRight | TurnDirection::MergeRight => (45.0, 0.45),
                    TurnDirection::Reverse => (-180.0, 0.3),
                };
                let pts = if degs == 0.0 {
                    vec![base, tip]
                } else {
                    vec![
                        base,
                        knee,
                        knee.project_away(len * reach, angle.rotate_degs(degs)),
                    ]
                };
                if let Ok(line) = PolyLine::new(pts) {
                    out.push(arrow_shape(&line, thickness, style.solid, gps));
                }
            }
        }
    }
    out
}

/// How far a painted arrow's head for a turn of `degs` reaches sideways from the stem's middle (metres, at full size).
fn arm_reach(degs: f64, style: &ArrowStyle) -> f64 {
    let (stem, hw, hl) = (style.stem_width, style.head_width, style.head_length);
    let r = hw * 0.5;
    let d = degs.abs().min(180.0).to_radians();
    if degs.abs() > 90.0 {
        // a U-turn's head comes back beside the stem
        return 2.0 * r + hw / 2.0;
    }
    r * (1.0 - d.cos()) + (stem + hl) * d.sin() + hw / 2.0 * d.cos()
}

/// A painted arrow from `base` pointing `angle`, `style.length` long, turning `degs` (negative: left): a straight stem,
/// for a turn bent round on a curve, then the head. The stem and the head as two polygons. `scale` shrinks what
/// reaches sideways (the curve, the head) to fit the lane; `branch`: the stem's first half is drawn already (by the
/// through arrow or another turn of the same arrow), so this turn starts where it bends.
fn painted_arrow(
    base: Pt2D,
    angle: Angle,
    style: &ArrowStyle,
    degs: f64,
    scale: f64,
    branch: bool,
) -> Vec<Polygon> {
    let (len, stem, hw, hl) = (
        style.length,
        style.stem_width,
        style.head_width * scale,
        style.head_length * scale,
    );
    let mut pts = vec![base];
    let mut dir = angle;
    let mut p;
    if degs == 0.0 {
        p = base.project_away(Distance::meters((len - hl).max(stem)), dir);
        pts.push(p);
    } else {
        // the stem runs half the length, bends round a curve as wide as the head, then the head points the new way
        p = base.project_away(Distance::meters(len * 0.5), dir);
        if branch {
            // from a little before the bend, so the arm joins the stem without a seam
            pts = vec![base.project_away(Distance::meters(len * 0.5 - stem), dir)];
        }
        pts.push(p);
        let r = hw * 0.5;
        let steps = ((degs.abs() / 15.0).ceil() as usize).max(2);
        let seg = r * degs.abs().to_radians() / steps as f64;
        for _ in 0..steps {
            let half = dir.rotate_degs(degs / steps as f64 / 2.0);
            p = p.project_away(Distance::meters(seg), half);
            dir = dir.rotate_degs(degs / steps as f64);
            pts.push(p);
        }
        p = p.project_away(Distance::meters(stem), dir);
        pts.push(p);
    }
    let mut out = Vec::new();
    // the stem: each point pushed out to both sides square to the way the stem runs there
    let side = |i: usize, sign: f64| {
        let a = if i == 0 {
            pts[0].angle_to(pts[1])
        } else if i == pts.len() - 1 {
            pts[i - 1].angle_to(pts[i])
        } else {
            let (a, b) = (pts[i - 1].angle_to(pts[i]), pts[i].angle_to(pts[i + 1]));
            a.rotate_degs(a.simple_shortest_rotation_towards(b) / 2.0)
        };
        pts[i].project_away(Distance::meters(stem / 2.0), a.rotate_degs(90.0 * sign))
    };
    let mut ring: Vec<Pt2D> = (0..pts.len()).map(|i| side(i, -1.0)).collect();
    ring.extend((0..pts.len()).rev().map(|i| side(i, 1.0)));
    ring.push(ring[0]);
    if let Ok(r) = Ring::new(ring) {
        out.push(r.into_polygon());
    }
    let tip = p.project_away(Distance::meters(hl), dir);
    let wing = |s: f64| p.project_away(Distance::meters(hw / 2.0), dir.rotate_degs(90.0 * s));
    if let Ok(r) = Ring::new(vec![wing(-1.0), tip, wing(1.0), wing(-1.0)]) {
        out.push(r.into_polygon());
    }
    out
}

fn arrow_shape(
    line: &PolyLine,
    thickness: Distance,
    solid: bool,
    gps: Option<&geom::GPSBounds>,
) -> geojson::Geometry {
    let arrow = line.make_arrow(thickness * 2.0, ArrowCap::Triangle);
    if solid {
        arrow.to_geojson(gps)
    } else {
        arrow
            .get_outer_ring()
            .to_outline(thickness / 2.0)
            .to_geojson(gps)
    }
}

fn draw_stop_lines(
    lane: &LaneSpec,
    center: &PolyLine,
    road: &Road,
    width: f64,
) -> Vec<(Polygon, &'static str)> {
    let mut results = Vec::new();

    if !matches!(
        lane.lt,
        LaneType::Driving | LaneType::Bus | LaneType::Biking
    ) {
        return results;
    }
    let thickness = Distance::meters(width);

    let stop_line = if lane.dir == Direction::Forward {
        &road.stop_line_end
    } else {
        &road.stop_line_start
    };
    // The distances are along the road before it was trimmed, the lane starts where it was trimmed
    // to. A line in the part that was trimmed off stands at the lane's end.
    let along_lane = |dist: Option<Distance>| {
        dist.map(|d| (d - road.trim_start).clamp(Distance::ZERO, center.length()))
    };

    // The vehicle line
    if let Some(dist) = along_lane(stop_line.vehicle_distance) {
        if let Ok((pt, angle)) = center.dist_along(dist) {
            results.push((
                Line::must_new(
                    pt.project_away(lane.width / 2.0, angle.rotate_degs(90.0)),
                    pt.project_away(lane.width / 2.0, angle.rotate_degs(-90.0)),
                )
                .make_polygons(thickness),
                "vehicle stop line",
            ));
        }
    }

    if let Some(dist) = along_lane(stop_line.bike_distance) {
        if let Ok((pt, angle)) = center.dist_along(dist) {
            results.push((
                Line::must_new(
                    pt.project_away(lane.width / 2.0, angle.rotate_degs(90.0)),
                    pt.project_away(lane.width / 2.0, angle.rotate_degs(-90.0)),
                )
                .make_polygons(thickness),
                "bike stop line",
            ));
        }
    }

    // TODO Change the rendering based on interruption too

    results
}

fn draw_parallel_parking_lines(
    lane: &LaneSpec,
    center: &PolyLine,
    streets: &StreetNetwork,
) -> Vec<Polygon> {
    let mut result = Vec::new();

    // No spots next to intersections
    let spots =
        (center.length() / streets.config.parallel_street_parking_spot_length).floor() - 2.0;
    let num_spots = if spots >= 1.0 {
        spots as usize
    } else {
        return result;
    };

    let leg_length = Distance::meters(1.0);
    for idx in 0..=num_spots {
        let (pt, lane_angle) = center.must_dist_along(
            streets.config.parallel_street_parking_spot_length * (1.0 + idx as f64),
        );
        let perp_angle = if streets.config.driving_side == DrivingSide::Right {
            lane_angle.rotate_degs(270.0)
        } else {
            lane_angle.rotate_degs(90.0)
        };
        // Find the outside of the lane. Actually, shift inside a little bit, since the line
        // will have thickness, but shouldn't really intersect the adjacent line
        // when drawn.
        let t_pt = pt.project_away(lane.width * 0.4, perp_angle);
        // The perp leg
        let p1 = t_pt.project_away(leg_length, perp_angle.opposite());
        result.push(Line::must_new(t_pt, p1).make_polygons(Distance::meters(0.25)));
        // Upper leg
        let p2 = t_pt.project_away(leg_length, lane_angle);
        result.push(Line::must_new(t_pt, p2).make_polygons(Distance::meters(0.25)));
        // Lower leg
        let p3 = t_pt.project_away(leg_length, lane_angle.opposite());
        result.push(Line::must_new(t_pt, p3).make_polygons(Distance::meters(0.25)));
    }

    result
}

fn draw_diagonal_parking_lines(
    lane: &LaneSpec,
    center: &PolyLine,
    streets: &StreetNetwork,
) -> Vec<Polygon> {
    let mut result = Vec::new();

    // No spots next to intersections
    // TODO This needs to account for the 45 degree angle too
    let spots = (center.length() / streets.config.vehicle_width_for_parking_spots).floor() - 2.0;
    let num_spots = if spots >= 1.0 {
        spots as usize
    } else {
        return result;
    };

    // TODO Would PolyLine::step_along be simpler?
    for idx in 0..=num_spots {
        let (pt, lane_angle) = center
            .must_dist_along(streets.config.vehicle_width_for_parking_spots * (1.0 + idx as f64));
        let offset = if lane.dir == Direction::Forward {
            -45.0
        } else {
            45.0
        };
        let diag_angle = if streets.config.driving_side == DrivingSide::Right {
            lane_angle.rotate_degs(270.0 + offset)
        } else {
            lane_angle.rotate_degs(90.0 + offset)
        };
        // Find the inside and outside of the lane
        // TODO Do trig, the length changes
        let outside_pt = pt.project_away(lane.width * 0.4, diag_angle);
        let inside_pt = pt.project_away(lane.width * 0.5, diag_angle.opposite());
        result.push(Line::must_new(outside_pt, inside_pt).make_polygons(Distance::meters(0.25)));
    }

    result
}

fn draw_perpendicular_parking_lines(
    lane: &LaneSpec,
    center: &PolyLine,
    streets: &StreetNetwork,
) -> Vec<Polygon> {
    let mut result = Vec::new();

    // No spots next to intersections
    let spots = (center.length() / streets.config.vehicle_width_for_parking_spots).floor() - 2.0;
    let num_spots = if spots >= 1.0 {
        spots as usize
    } else {
        return result;
    };

    for idx in 0..=num_spots {
        let (pt, lane_angle) = center
            .must_dist_along(streets.config.vehicle_width_for_parking_spots * (1.0 + idx as f64));
        let perp_angle = if streets.config.driving_side == DrivingSide::Right {
            lane_angle.rotate_degs(270.0)
        } else {
            lane_angle.rotate_degs(90.0)
        };
        // Find the inside and outside of the lane
        let outside_pt = pt.project_away(lane.width * 0.4, perp_angle);
        let inside_pt = pt.project_away(lane.width * 0.5, perp_angle.opposite());
        result.push(Line::must_new(outside_pt, inside_pt).make_polygons(Distance::meters(0.25)));
    }

    result
}

fn draw_sidewalk_lines(lane: &LaneSpec, center: &PolyLine) -> Vec<Polygon> {
    center
        .step_along(lane.width, lane.width)
        .into_iter()
        .map(|(pt, angle)| {
            // Project away an arbitrary amount
            let pt2 = pt.project_away(Distance::meters(1.0), angle);
            perp_line(Line::must_new(pt, pt2), lane.width).make_polygons(Distance::meters(0.25))
        })
        .collect()
}

fn draw_path_outlines(lane: &LaneSpec, center: &PolyLine) -> Vec<Polygon> {
    let mut result = Vec::new();
    // Dashed lines on both sides
    for dir in [-1.0, 1.0] {
        // A bend tighter than half the path's width can't be shifted; leave that side undashed
        let Ok(pl) = center.shift_either_direction(dir * lane.width / 2.0) else {
            continue;
        };
        result.extend(pl.exact_dashed_polygons(
            Distance::meters(0.25),
            Distance::meters(1.0),
            Distance::meters(1.5),
        ));
    }
    result
}

// this always does it at pt1
fn perp_line(l: Line, length: Distance) -> Line {
    let pt1 = l.shift_right(length / 2.0).pt1();
    let pt2 = l.shift_left(length / 2.0).pt1();
    Line::must_new(pt1, pt2)
}
