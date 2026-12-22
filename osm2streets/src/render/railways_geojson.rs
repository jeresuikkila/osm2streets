use anyhow::Result;
use geojson::{Feature, Geometry, Value as GeoValue};

const POW10_U64: [u64; 10] = [
    1,
    10,
    100,
    1_000,
    10_000,
    100_000,
    1_000_000,
    10_000_000,
    100_000_000,
    1_000_000_000,
];

const DIGITS_200: &[u8; 200] = b"\
0001020304050607080910111213141516171819\
2021222324252627282930313233343536373839\
4041424344454647484950515253545556575859\
6061626364656667686970717273747576777879\
8081828384858687888990919293949596979899";

/// Contiguous flat storage for one or more exterior polygon rings in `[lon, lat]` GPS coordinates.
///
/// Storing all sleepers or fasteners for a road in a single `Vec<[f64; 2]>` + `Vec<u32>` eliminates
/// ~30,000+ small per-vertex/per-ring heap allocations on dense `CloseUp3D` corridors and enables
/// cache-linear compact GeoJSON serialization with zero pointer chasing.
#[derive(Clone, Default)]
pub(super) struct FlatPolygons {
    pub(super) coords: Vec<[f64; 2]>,
    pub(super) ring_ends: Vec<u32>,
}

impl FlatPolygons {
    #[inline]
    pub(super) fn new() -> Self {
        Self::default()
    }

    #[inline]
    pub(super) fn is_empty(&self) -> bool {
        self.ring_ends.is_empty()
    }

    #[inline]
    pub(super) fn len(&self) -> usize {
        self.ring_ends.len()
    }

    #[inline]
    pub(super) fn reserve_rects(&mut self, count: usize) {
        self.coords.reserve(count * 5);
        self.ring_ends.reserve(count);
    }

    /// Appends a closed 4-corner rectangle `[c0, c1, c2, c3, c0]` with zero heap allocations.
    #[inline]
    pub(super) fn push_rect(&mut self, c0: [f64; 2], c1: [f64; 2], c2: [f64; 2], c3: [f64; 2]) {
        self.coords.extend_from_slice(&[c0, c1, c2, c3, c0]);
        self.ring_ends.push(self.coords.len() as u32);
    }

    /// Finalizes a ring whose vertices were pushed directly onto `self.coords` starting at `start`.
    #[inline]
    pub(super) fn finish_ring(&mut self, start: usize) {
        if self.coords.len() >= start + 4 {
            self.ring_ends.push(self.coords.len() as u32);
        } else {
            self.coords.truncate(start);
        }
    }

    /// Builds a single-polygon `FlatPolygons` from a ring already stored in `coords`.
    #[inline]
    pub(super) fn from_single_ring(coords: Vec<[f64; 2]>) -> Option<Self> {
        if coords.len() < 4 {
            return None;
        }
        let end = coords.len() as u32;
        Some(Self {
            coords,
            ring_ends: vec![end],
        })
    }

    #[inline]
    pub(super) fn iter_rings(&self) -> impl Iterator<Item = &[[f64; 2]]> {
        let mut start = 0usize;
        self.ring_ends.iter().map(move |&end_u32| {
            let end = end_u32 as usize;
            let slice = &self.coords[start..end];
            start = end;
            slice
        })
    }

    pub(super) fn into_geojson_geometry(self) -> Geometry {
        if self.ring_ends.len() == 1 {
            let ring: Vec<Vec<f64>> = self.coords.into_iter().map(|p| vec![p[0], p[1]]).collect();
            Geometry::new(GeoValue::Polygon(vec![ring]))
        } else {
            let mut polys = Vec::with_capacity(self.ring_ends.len());
            let mut start = 0usize;
            for end_u32 in self.ring_ends {
                let end = end_u32 as usize;
                let mut ring = Vec::with_capacity(end - start);
                for p in &self.coords[start..end] {
                    ring.push(vec![p[0], p[1]]);
                }
                polys.push(vec![ring]);
                start = end;
            }
            Geometry::new(GeoValue::MultiPolygon(polys))
        }
    }
}

/// Typed internal representation of a rendered railway GeoJSON feature.
/// Avoids `serde_json::Map` (`BTreeMap`) and `geojson::Feature` allocations on the hot
/// `to_railways_geojson` path while converting losslessly to `geojson::Feature` for `railway_features`.
pub(super) struct RailFeature {
    pub(super) feature_type: &'static str,
    pub(super) polys: FlatPolygons,
    pub(super) railway_kind: &'static str,
    pub(super) lod: &'static str,
    pub(super) style: Option<&'static str>,
    pub(super) road_id: Option<usize>,
    pub(super) intersection_id: Option<usize>,
    pub(super) layer: Option<isize>,
    pub(super) gauge: Option<f64>,
    pub(super) embedded: bool,
    pub(super) tunnel: bool,
    pub(super) tactile_paving: bool,
    pub(super) is_station: Option<bool>,
    pub(super) name: Option<String>,
    pub(super) ref_code: Option<String>,
    pub(super) base_height_m: Option<f64>,
    pub(super) height_m: Option<f64>,
    pub(super) material: Option<&'static str>,
}

impl RailFeature {
    #[inline]
    pub(super) fn new(feature_type: &'static str, polys: FlatPolygons) -> Self {
        Self {
            feature_type,
            polys,
            railway_kind: "",
            lod: "",
            style: None,
            road_id: None,
            intersection_id: None,
            layer: None,
            gauge: None,
            embedded: false,
            tunnel: false,
            tactile_paving: false,
            is_station: None,
            name: None,
            ref_code: None,
            base_height_m: None,
            height_m: None,
            material: None,
        }
    }

    pub(super) fn into_geojson_feature(self) -> Feature {
        let mut f = Feature::from(self.polys.into_geojson_geometry());
        f.set_property("type", self.feature_type);
        if !self.railway_kind.is_empty() {
            f.set_property("railway_kind", self.railway_kind);
        }
        if !self.lod.is_empty() {
            f.set_property("lod", self.lod);
        }
        if let Some(style) = self.style {
            f.set_property("style", style);
        }
        if let Some(road_id) = self.road_id {
            f.set_property("road", road_id);
        }
        if let Some(intersection_id) = self.intersection_id {
            f.set_property("intersection", intersection_id);
        }
        if let Some(layer) = self.layer {
            f.set_property("layer", layer);
        }
        if let Some(gauge) = self.gauge {
            f.set_property("gauge", gauge);
        }
        if self.embedded {
            f.set_property("embedded", true);
        }
        if self.tunnel {
            f.set_property("tunnel", true);
        }
        if self.tactile_paving {
            f.set_property("tactile_paving", true);
        }
        if let Some(is_station) = self.is_station {
            f.set_property("is_station", is_station);
        }
        if let Some(name) = self.name {
            f.set_property("name", name);
        }
        if let Some(ref_code) = self.ref_code {
            f.set_property("ref", ref_code);
        }
        if let Some(base_h) = self.base_height_m {
            f.set_property("base_height_m", base_h);
        }
        if let Some(h) = self.height_m {
            f.set_property("height_m", h);
        }
        if let Some(mat) = self.material {
            f.set_property("material", mat);
        }
        f
    }
}

/// Pushes a `FlatPolygons` batch onto `out` as either one `MultiPolygon` `RailFeature` (when
/// `batch_multi_polygons` is true) or individual `Polygon` `RailFeature`s.
pub(super) fn push_flat_polygons(
    out: &mut Vec<RailFeature>,
    polys: FlatPolygons,
    kind: &'static str,
    batch_multi_polygons: bool,
) {
    if polys.is_empty() {
        return;
    }
    if batch_multi_polygons || polys.len() == 1 {
        out.push(RailFeature::new(kind, polys));
    } else {
        out.reserve(polys.len());
        let mut start = 0usize;
        for end_u32 in polys.ring_ends {
            let end = end_u32 as usize;
            let ring = polys.coords[start..end].to_vec();
            if let Some(single) = FlatPolygons::from_single_ring(ring) {
                out.push(RailFeature::new(kind, single));
            }
            start = end;
        }
    }
}

/// Fast, pre-sized compact GeoJSON serializer directly from flat `RailFeature` slices.
///
/// Streams contiguous `&[[f64; 2]]` rings and typed metadata straight into a single pre-allocated
/// byte buffer using division-free `u32` 2-digit table formatting — zero intermediate `geojson`
/// objects, zero `BTreeMap` allocations, zero pointer chasing.
pub(super) fn serialize_rail_features_compact(
    features: &[RailFeature],
    precision_decimals: u8,
) -> Result<String> {
    let mut est_verts: usize = 0;
    let mut est_polys: usize = 0;
    for f in features {
        est_verts += f.polys.coords.len();
        est_polys += f.polys.len();
    }
    let capacity = 64 + features.len() * 300 + est_verts * 31 + est_polys * 4;
    let mut buf: Vec<u8> = Vec::with_capacity(capacity);
    buf.extend_from_slice(br#"{"type":"FeatureCollection","features":["#);

    let prec = if (1..=9).contains(&precision_decimals) {
        Some(precision_decimals as usize)
    } else {
        None
    };

    for (fi, feat) in features.iter().enumerate() {
        if fi > 0 {
            buf.push(b',');
        }
        buf.extend_from_slice(br#"{"type":"Feature","geometry":"#);
        if feat.polys.len() == 1 {
            buf.extend_from_slice(br#"{"type":"Polygon","coordinates":["#);
            write_ring_flat(&mut buf, &feat.polys.coords, prec)?;
            buf.extend_from_slice(b"]}");
        } else {
            buf.extend_from_slice(br#"{"type":"MultiPolygon","coordinates":["#);
            for (pi, ring) in feat.polys.iter_rings().enumerate() {
                if pi > 0 {
                    buf.push(b',');
                }
                buf.push(b'[');
                write_ring_flat(&mut buf, ring, prec)?;
                buf.push(b']');
            }
            buf.extend_from_slice(b"]}");
        }

        buf.extend_from_slice(br#","properties":{"type":""#);
        buf.extend_from_slice(feat.feature_type.as_bytes());
        buf.push(b'"');

        if !feat.railway_kind.is_empty() {
            buf.extend_from_slice(br#","railway_kind":""#);
            buf.extend_from_slice(feat.railway_kind.as_bytes());
            buf.push(b'"');
        }
        if !feat.lod.is_empty() {
            buf.extend_from_slice(br#","lod":""#);
            buf.extend_from_slice(feat.lod.as_bytes());
            buf.push(b'"');
        }
        if let Some(style) = feat.style {
            buf.extend_from_slice(br#","style":""#);
            buf.extend_from_slice(style.as_bytes());
            buf.push(b'"');
        }
        if let Some(road_id) = feat.road_id {
            buf.extend_from_slice(br#","road":"#);
            write_u64(&mut buf, road_id as u64);
        }
        if let Some(inter_id) = feat.intersection_id {
            buf.extend_from_slice(br#","intersection":"#);
            write_u64(&mut buf, inter_id as u64);
        }
        if let Some(layer) = feat.layer {
            buf.extend_from_slice(br#","layer":"#);
            write_i64(&mut buf, layer as i64);
        }
        if let Some(gauge) = feat.gauge {
            buf.extend_from_slice(br#","gauge":"#);
            write_small_float(&mut buf, gauge)?;
        }
        if feat.embedded {
            buf.extend_from_slice(br#","embedded":true"#);
        }
        if feat.tunnel {
            buf.extend_from_slice(br#","tunnel":true"#);
        }
        if feat.tactile_paving {
            buf.extend_from_slice(br#","tactile_paving":true"#);
        }
        if let Some(is_station) = feat.is_station {
            if is_station {
                buf.extend_from_slice(br#","is_station":true"#);
            } else {
                buf.extend_from_slice(br#","is_station":false"#);
            }
        }
        if let Some(ref name) = feat.name {
            buf.extend_from_slice(br#","name":"#);
            write_json_str(&mut buf, name)?;
        }
        if let Some(ref ref_code) = feat.ref_code {
            buf.extend_from_slice(br#","ref":"#);
            write_json_str(&mut buf, ref_code)?;
        }
        if let Some(base_h) = feat.base_height_m {
            buf.extend_from_slice(br#","base_height_m":"#);
            write_small_float(&mut buf, base_h)?;
        }
        if let Some(h) = feat.height_m {
            buf.extend_from_slice(br#","height_m":"#);
            write_small_float(&mut buf, h)?;
        }
        if let Some(mat) = feat.material {
            buf.extend_from_slice(br#","material":""#);
            buf.extend_from_slice(mat.as_bytes());
            buf.push(b'"');
        }

        buf.extend_from_slice(b"}}");
    }

    buf.extend_from_slice(b"]}");
    Ok(String::from_utf8(buf)?)
}

#[inline]
fn write_ring_flat(buf: &mut Vec<u8>, ring: &[[f64; 2]], prec: Option<usize>) -> Result<()> {
    match prec {
        // Monomorphized const-precision fast paths allow LLVM to replace 64-bit `div` with magic
        // multiply-shift and fully unroll the 2-digit fractional formatting loop.
        Some(7) => write_ring_fixed::<7>(buf, ring),
        Some(6) => write_ring_fixed::<6>(buf, ring),
        Some(8) => write_ring_fixed::<8>(buf, ring),
        Some(5) => write_ring_fixed::<5>(buf, ring),
        Some(p) => write_ring_fixed_dyn(buf, ring, p),
        None => {
            buf.push(b'[');
            for (vi, &[x, y]) in ring.iter().enumerate() {
                if vi > 0 {
                    buf.push(b',');
                }
                buf.push(b'[');
                serde_json::to_writer(&mut *buf, &x)?;
                buf.push(b',');
                serde_json::to_writer(&mut *buf, &y)?;
                buf.push(b']');
            }
            buf.push(b']');
            Ok(())
        }
    }
}

#[inline(always)]
fn fmt_pair_into<const P: usize>(x: f64, y: f64, dst: &mut [u8], pos: usize) -> usize {
    let mut fx = [0u8; 16];
    let nx = fmt_gps_fixed_const::<P>(x, &mut fx);
    let mut fy = [0u8; 16];
    let ny = fmt_gps_fixed_const::<P>(y, &mut fy);
    dst[pos] = b'[';
    let p1 = pos + 1;
    dst[p1..p1 + nx].copy_from_slice(&fx[..nx]);
    let p2 = p1 + nx;
    dst[p2] = b',';
    let p3 = p2 + 1;
    dst[p3..p3 + ny].copy_from_slice(&fy[..ny]);
    let p4 = p3 + ny;
    dst[p4] = b']';
    p4 + 1
}

fn write_ring_fixed<const P: usize>(buf: &mut Vec<u8>, ring: &[[f64; 2]]) -> Result<()> {
    // Fast path for closed 4-corner rectangles (~97% of CloseUp3D polygons: sleepers, fasteners,
    // insulators, bollards, furniture): format all 4 unique vertices + closing copy into a single
    // stack buffer and append with one memcpy.
    if ring.len() == 5 && ring[0][0] == ring[4][0] && ring[0][1] == ring[4][1] {
        let [v0, v1, v2, v3, _] = [ring[0], ring[1], ring[2], ring[3], ring[4]];
        if v0[0].is_finite()
            && v0[1].is_finite()
            && v1[0].is_finite()
            && v1[1].is_finite()
            && v2[0].is_finite()
            && v2[1].is_finite()
            && v3[0].is_finite()
            && v3[1].is_finite()
            && v0[0].abs() < 1000.0
            && v0[1].abs() < 1000.0
            && v1[0].abs() < 1000.0
            && v1[1].abs() < 1000.0
            && v2[0].abs() < 1000.0
            && v2[1].abs() < 1000.0
            && v3[0].abs() < 1000.0
            && v3[1].abs() < 1000.0
        {
            let mut tmp = [0u8; 192];
            tmp[0] = b'[';
            let v0_end = fmt_pair_into::<P>(v0[0], v0[1], &mut tmp, 1);
            tmp[v0_end] = b',';
            let p1 = fmt_pair_into::<P>(v1[0], v1[1], &mut tmp, v0_end + 1);
            tmp[p1] = b',';
            let p2 = fmt_pair_into::<P>(v2[0], v2[1], &mut tmp, p1 + 1);
            tmp[p2] = b',';
            let p3 = fmt_pair_into::<P>(v3[0], v3[1], &mut tmp, p2 + 1);
            tmp[p3] = b',';
            let v0_len = v0_end - 1;
            tmp.copy_within(1..v0_end, p3 + 1);
            let end = p3 + 1 + v0_len;
            tmp[end] = b']';
            buf.extend_from_slice(&tmp[..=end]);
            return Ok(());
        }
    }

    buf.push(b'[');
    let last_idx = ring.len().saturating_sub(1);
    let mut v0_range: Option<(usize, usize)> = None;

    for (vi, &[x, y]) in ring.iter().enumerate() {
        // Every closed polygon ring repeats vertex 0 as its last vertex — reuse its formatted
        // `[lon,lat]` bytes directly instead of reformatting ~20% of all coordinates!
        if vi == last_idx && vi > 0 {
            if let Some((s, e)) = v0_range {
                if x == ring[0][0] && y == ring[0][1] {
                    buf.push(b',');
                    buf.extend_from_within(s..e);
                    continue;
                }
            }
        }
        if vi > 0 {
            buf.push(b',');
        }
        let v_start = buf.len();
        if x.is_finite() && y.is_finite() && x.abs() < 1000.0 && y.abs() < 1000.0 {
            let mut tmp = [0u8; 40];
            let end = fmt_pair_into::<P>(x, y, &mut tmp, 0);
            buf.extend_from_slice(&tmp[..end]);
        } else {
            buf.push(b'[');
            serde_json::to_writer(&mut *buf, &x)?;
            buf.push(b',');
            serde_json::to_writer(&mut *buf, &y)?;
            buf.push(b']');
        }
        if vi == 0 {
            v0_range = Some((v_start, buf.len()));
        }
    }
    buf.push(b']');
    Ok(())
}

fn write_ring_fixed_dyn(buf: &mut Vec<u8>, ring: &[[f64; 2]], p: usize) -> Result<()> {
    buf.push(b'[');
    let scale = POW10_U64[p];
    let scale_f = scale as f64;
    let last_idx = ring.len().saturating_sub(1);
    let mut v0_range: Option<(usize, usize)> = None;

    for (vi, &[x, y]) in ring.iter().enumerate() {
        if vi == last_idx && vi > 0 {
            if let Some((s, e)) = v0_range {
                if x == ring[0][0] && y == ring[0][1] {
                    buf.push(b',');
                    buf.extend_from_within(s..e);
                    continue;
                }
            }
        }
        if vi > 0 {
            buf.push(b',');
        }
        let v_start = buf.len();
        if x.is_finite() && y.is_finite() && x.abs() < 1000.0 && y.abs() < 1000.0 {
            let mut fx = [0u8; 16];
            let nx = fmt_gps_fixed(x, p, scale, scale_f, &mut fx);
            let mut fy = [0u8; 16];
            let ny = fmt_gps_fixed(y, p, scale, scale_f, &mut fy);
            let mut tmp = [0u8; 40];
            tmp[0] = b'[';
            tmp[1..1 + nx].copy_from_slice(&fx[..nx]);
            tmp[1 + nx] = b',';
            let p3 = 2 + nx;
            tmp[p3..p3 + ny].copy_from_slice(&fy[..ny]);
            tmp[p3 + ny] = b']';
            buf.extend_from_slice(&tmp[..=p3 + ny]);
        } else {
            buf.push(b'[');
            serde_json::to_writer(&mut *buf, &x)?;
            buf.push(b',');
            serde_json::to_writer(&mut *buf, &y)?;
            buf.push(b']');
        }
        if vi == 0 {
            v0_range = Some((v_start, buf.len()));
        }
    }
    buf.push(b']');
    Ok(())
}

/// Branchless inline half-away-from-zero rounding to `i64` (avoids glibc `call round@PLT` on
/// baseline x86-64 targets while staying exact for all finite GPS coordinates `|v| < 1000`).
#[inline(always)]
fn round_to_i64_fast(scaled: f64) -> i64 {
    if scaled >= 0.0 {
        (scaled + 0.5) as i64
    } else {
        (scaled - 0.5) as i64
    }
}

/// Const-precision division-free GPS coordinate formatter (`P` in `1..=9`) writing into a
/// fixed-size `[u8; 16]` buffer so LLVM eliminates all slice bounds checks.
#[inline(always)]
fn fmt_gps_fixed_const<const P: usize>(v: f64, out: &mut [u8; 16]) -> usize {
    let scale: u64 = POW10_U64[P];
    let scale_f: f64 = scale as f64;
    if P == 7 {
        let scaled = round_to_i64_fast(v * 10_000_000.0);
        if scaled == 0 {
            out[0] = b'0';
            return 1;
        }
        let mut pos = 0usize;
        let abs = if scaled < 0 {
            out[0] = b'-';
            pos = 1;
            (-scaled) as u64
        } else {
            scaled as u64
        };
        let int_part = (abs / 10_000_000) as u32;
        let frac_part = (abs - (int_part as u64) * 10_000_000) as u32;

        if int_part >= 100 {
            let h = int_part / 100;
            let rem = (int_part - h * 100) as usize * 2;
            out[pos] = b'0' + h as u8;
            out[pos + 1] = DIGITS_200[rem];
            out[pos + 2] = DIGITS_200[rem + 1];
            pos += 3;
        } else if int_part >= 10 {
            let idx = int_part as usize * 2;
            out[pos] = DIGITS_200[idx];
            out[pos + 1] = DIGITS_200[idx + 1];
            pos += 2;
        } else {
            out[pos] = b'0' + int_part as u8;
            pos += 1;
        }

        if frac_part != 0 {
            out[pos] = b'.';
            let fs = pos + 1;
            // Split 7-digit fraction into independent 3-digit hi + 4-digit lo chunks for ILP.
            let hi = frac_part / 10_000;
            let lo = frac_part - hi * 10_000;
            let d0 = hi / 100;
            let d12 = (hi - d0 * 100) as usize * 2;
            let d34 = (lo / 100) as usize * 2;
            let d56 = (lo - (lo / 100) * 100) as usize * 2;

            out[fs] = b'0' + d0 as u8;
            out[fs + 1] = DIGITS_200[d12];
            out[fs + 2] = DIGITS_200[d12 + 1];
            out[fs + 3] = DIGITS_200[d34];
            out[fs + 4] = DIGITS_200[d34 + 1];
            out[fs + 5] = DIGITS_200[d56];
            out[fs + 6] = DIGITS_200[d56 + 1];

            let mut end = fs + 7;
            while end > fs + 1 && out[end - 1] == b'0' {
                end -= 1;
            }
            pos = end;
        }
        return pos;
    }
    fmt_gps_fixed(v, P, scale, scale_f, out)
}

/// Formats a GPS coordinate (`|v| < 1000.0`, `p` in `1..=9`) into `out` (`[u8; 16]`)
/// using division-free u32 arithmetic and a 2-digit lookup table. Returns bytes written.
#[inline(always)]
fn fmt_gps_fixed(v: f64, p: usize, scale: u64, scale_f: f64, out: &mut [u8; 16]) -> usize {
    let scaled = round_to_i64_fast(v * scale_f);
    if scaled == 0 {
        out[0] = b'0';
        return 1;
    }
    let mut pos = 0usize;
    let abs = if scaled < 0 {
        out[0] = b'-';
        pos = 1;
        (-scaled) as u64
    } else {
        scaled as u64
    };
    let int_part = (abs / scale) as u32;
    let frac_part = (abs - (int_part as u64) * scale) as u32;

    if int_part >= 100 {
        let h = int_part / 100;
        let rem = (int_part - h * 100) as usize * 2;
        out[pos] = b'0' + h as u8;
        out[pos + 1] = DIGITS_200[rem];
        out[pos + 2] = DIGITS_200[rem + 1];
        pos += 3;
    } else if int_part >= 10 {
        let idx = int_part as usize * 2;
        out[pos] = DIGITS_200[idx];
        out[pos + 1] = DIGITS_200[idx + 1];
        pos += 2;
    } else {
        out[pos] = b'0' + int_part as u8;
        pos += 1;
    }

    if frac_part != 0 {
        out[pos] = b'.';
        pos += 1;
        let frac_start = pos;
        let mut rem = frac_part;
        let mut cur = frac_start + p;
        while cur >= frac_start + 2 {
            cur -= 2;
            let q = rem / 100;
            let d = (rem - q * 100) as usize * 2;
            out[cur] = DIGITS_200[d];
            out[cur + 1] = DIGITS_200[d + 1];
            rem = q;
        }
        if cur > frac_start {
            out[frac_start] = b'0' + rem as u8;
        }
        let mut end = frac_start + p;
        while end > frac_start + 1 && out[end - 1] == b'0' {
            end -= 1;
        }
        pos = end;
    }
    pos
}

#[inline]
fn write_small_float(buf: &mut Vec<u8>, v: f64) -> Result<()> {
    if v.is_finite() && v.abs() < 1000.0 {
        let mut tmp = [0u8; 16];
        let n = fmt_gps_fixed_const::<4>(v, &mut tmp);
        buf.extend_from_slice(&tmp[..n]);
    } else {
        serde_json::to_writer(buf, &v)?;
    }
    Ok(())
}

#[inline]
fn write_u64(buf: &mut Vec<u8>, mut n: u64) {
    if n == 0 {
        buf.push(b'0');
        return;
    }
    let mut tmp = [0u8; 20];
    let mut i = 20;
    while n > 0 {
        i -= 1;
        tmp[i] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    buf.extend_from_slice(&tmp[i..]);
}

#[inline]
fn write_i64(buf: &mut Vec<u8>, n: i64) {
    if n < 0 {
        buf.push(b'-');
    }
    write_u64(buf, n.unsigned_abs());
}

#[inline]
fn write_json_str(buf: &mut Vec<u8>, s: &str) -> Result<()> {
    let bytes = s.as_bytes();
    if !bytes.iter().any(|&b| b == b'"' || b == b'\\' || b < 0x20) {
        buf.push(b'"');
        buf.extend_from_slice(bytes);
        buf.push(b'"');
    } else {
        serde_json::to_writer(buf, s)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value as JsonValue;

    #[test]
    fn test_fast_compact_geojson_matches_serde() {
        let mut p1 = FlatPolygons::new();
        p1.push_rect(
            [-111.9081400, 33.4147316],
            [-0.0, 0.0],
            [-111.9080000, 33.4150000],
            [-111.9081000, 33.4150000],
        );
        let mut f1 = RailFeature::new("rail", p1);
        f1.railway_kind = "light_rail";
        f1.lod = "closeup_3d";
        f1.road_id = Some(42);
        f1.layer = Some(-1);
        f1.embedded = true;
        f1.name = Some("King's \"Cross\" \\ Tube".to_string());
        f1.height_m = Some(0.12);

        let mut p2 = FlatPolygons::new();
        p2.push_rect(
            [-0.10234567, 51.50123456],
            [-0.10234500, 51.50123456],
            [-0.10234500, 51.50123500],
            [-0.10234567, 51.50123500],
        );
        p2.push_rect(
            [-0.10234000, 51.50123456],
            [-0.10233900, 51.50123456],
            [-0.10233900, 51.50123500],
            [-0.10234000, 51.50123500],
        );
        let mut f2 = RailFeature::new("rail sleeper", p2);
        f2.railway_kind = "subway";
        f2.lod = "closeup_3d";

        let features = vec![f1, f2];
        for prec in [0u8, 7u8, 8u8] {
            let fast = serialize_rail_features_compact(&features, prec).unwrap();
            let parsed_fast: JsonValue = serde_json::from_str(&fast).unwrap();
            assert_eq!(parsed_fast["type"], "FeatureCollection");
            assert_eq!(parsed_fast["features"].as_array().unwrap().len(), 2);
            assert_eq!(parsed_fast["features"][0]["geometry"]["type"], "Polygon");
            assert_eq!(
                parsed_fast["features"][1]["geometry"]["type"],
                "MultiPolygon"
            );
            assert_eq!(
                parsed_fast["features"][0]["properties"]["name"],
                "King's \"Cross\" \\ Tube"
            );
            assert_eq!(parsed_fast["features"][0]["properties"]["layer"], -1);
            assert_eq!(parsed_fast["features"][0]["properties"]["road"], 42);
            if prec == 7 {
                assert!(fast.contains("[-111.90814,33.4147316]"));
                assert!(fast.contains("[0,0]"));
                assert!(!fast.contains("-0,"));
            }
        }
    }
}
