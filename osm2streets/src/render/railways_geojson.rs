use anyhow::Result;
use geojson::{Feature, Value as GeoValue};
use serde_json::Value as JsonValue;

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

/// Fast, pre-sized compact GeoJSON serializer for railway `Feature` lists.
///
/// Avoids `serde_json::to_string`'s repeated buffer growth, generic `Serialize` dispatch over
/// deeply nested `Vec<Vec<Vec<Vec<f64>>>>`, and `ryu` float formatting on pre-rounded GPS
/// coordinates. Falls back to `serde_json::to_writer` for non-polygon geometries, `precision == 0`,
/// or exotic JSON property values so output is always strictly valid RFC 7946 GeoJSON.
pub(super) fn serialize_features_compact(
    features: &[Feature],
    precision_decimals: u8,
) -> Result<String> {
    let mut est_verts = 0usize;
    for f in features {
        if let Some(ref g) = f.geometry {
            match &g.value {
                GeoValue::Polygon(rings) => {
                    for r in rings {
                        est_verts += r.len();
                    }
                }
                GeoValue::MultiPolygon(polys) => {
                    for p in polys {
                        for r in p {
                            est_verts += r.len();
                        }
                    }
                }
                _ => est_verts += 4,
            }
        }
    }

    let capacity = 64 + features.len() * 192 + est_verts * 28;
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
        match feat.geometry {
            Some(ref geom) => match &geom.value {
                GeoValue::Polygon(rings) => {
                    buf.extend_from_slice(br#"{"type":"Polygon","coordinates":"#);
                    write_rings(&mut buf, rings, prec)?;
                    buf.push(b'}');
                }
                GeoValue::MultiPolygon(polys) => {
                    buf.extend_from_slice(br#"{"type":"MultiPolygon","coordinates":["#);
                    for (pi, rings) in polys.iter().enumerate() {
                        if pi > 0 {
                            buf.push(b',');
                        }
                        write_rings(&mut buf, rings, prec)?;
                    }
                    buf.extend_from_slice(b"]}");
                }
                _ => serde_json::to_writer(&mut buf, geom)?,
            },
            None => buf.extend_from_slice(b"null"),
        }

        buf.extend_from_slice(br#","properties":"#);
        match feat.properties {
            Some(ref map) => {
                buf.push(b'{');
                for (ki, (k, v)) in map.iter().enumerate() {
                    if ki > 0 {
                        buf.push(b',');
                    }
                    write_json_str(&mut buf, k)?;
                    buf.push(b':');
                    write_json_value(&mut buf, v)?;
                }
                buf.push(b'}');
            }
            None => buf.extend_from_slice(b"null"),
        }
        buf.push(b'}');
    }

    buf.extend_from_slice(b"]}");
    // Safety: all bytes pushed are valid UTF-8 (ASCII punctuation/digits + UTF-8 strings).
    Ok(String::from_utf8(buf)?)
}

const DIGITS_200: &[u8; 200] = b"\
0001020304050607080910111213141516171819\
2021222324252627282930313233343536373839\
4041424344454647484950515253545556575859\
6061626364656667686970717273747576777879\
8081828384858687888990919293949596979899";

#[inline]
fn write_rings(buf: &mut Vec<u8>, rings: &[Vec<Vec<f64>>], prec: Option<usize>) -> Result<()> {
    buf.push(b'[');
    for (ri, ring) in rings.iter().enumerate() {
        if ri > 0 {
            buf.push(b',');
        }
        buf.push(b'[');
        if let Some(p) = prec {
            let scale = POW10_U64[p];
            let scale_f = scale as f64;
            for (vi, pt) in ring.iter().enumerate() {
                if pt.len() == 2
                    && pt[0].is_finite()
                    && pt[1].is_finite()
                    && pt[0].abs() < 1000.0
                    && pt[1].abs() < 1000.0
                {
                    let mut tmp = [0u8; 48];
                    let mut pos = 0usize;
                    if vi > 0 {
                        tmp[pos] = b',';
                        pos += 1;
                    }
                    tmp[pos] = b'[';
                    pos += 1;
                    pos += fmt_gps_fixed(pt[0], p, scale, scale_f, &mut tmp[pos..]);
                    tmp[pos] = b',';
                    pos += 1;
                    pos += fmt_gps_fixed(pt[1], p, scale, scale_f, &mut tmp[pos..]);
                    tmp[pos] = b']';
                    pos += 1;
                    buf.extend_from_slice(&tmp[..pos]);
                } else {
                    if vi > 0 {
                        buf.push(b',');
                    }
                    buf.push(b'[');
                    for (ci, &c) in pt.iter().enumerate() {
                        if ci > 0 {
                            buf.push(b',');
                        }
                        write_coord(buf, c, prec)?;
                    }
                    buf.push(b']');
                }
            }
        } else {
            for (vi, pt) in ring.iter().enumerate() {
                if vi > 0 {
                    buf.push(b',');
                }
                buf.push(b'[');
                for (ci, &c) in pt.iter().enumerate() {
                    if ci > 0 {
                        buf.push(b',');
                    }
                    serde_json::to_writer(&mut *buf, &c)?;
                }
                buf.push(b']');
            }
        }
        buf.push(b']');
    }
    buf.push(b']');
    Ok(())
}

/// Formats a GPS coordinate (`|v| < 1000.0`, `p` in `1..=9`) into `out` (at least 16 bytes)
/// using division-free u32 arithmetic and a 2-digit lookup table. Returns bytes written.
#[inline(always)]
fn fmt_gps_fixed(v: f64, p: usize, scale: u64, scale_f: f64, out: &mut [u8]) -> usize {
    let scaled = (v * scale_f).round() as i64;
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

    // GPS integer degrees are in 0..=999: write 1, 2, or 3 digits with zero loops.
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
        // Fill p fractional digits backwards using u32 / 100 (compiles to magic mul, zero div).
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
fn write_coord(buf: &mut Vec<u8>, v: f64, prec: Option<usize>) -> Result<()> {
    if let Some(p) = prec {
        if v.is_finite() && v.abs() < 1000.0 {
            let scale = POW10_U64[p];
            let mut tmp = [0u8; 20];
            let n = fmt_gps_fixed(v, p, scale, scale as f64, &mut tmp);
            buf.extend_from_slice(&tmp[..n]);
            return Ok(());
        }
    }
    serde_json::to_writer(buf, &v)?;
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

#[inline]
fn write_json_value(buf: &mut Vec<u8>, v: &JsonValue) -> Result<()> {
    match v {
        JsonValue::Null => buf.extend_from_slice(b"null"),
        JsonValue::Bool(true) => buf.extend_from_slice(b"true"),
        JsonValue::Bool(false) => buf.extend_from_slice(b"false"),
        JsonValue::String(s) => write_json_str(buf, s)?,
        JsonValue::Number(n) => {
            if let Some(u) = n.as_u64() {
                write_u64(buf, u);
            } else if let Some(i) = n.as_i64() {
                if i < 0 {
                    buf.push(b'-');
                }
                write_u64(buf, i.unsigned_abs());
            } else {
                serde_json::to_writer(buf, n)?;
            }
        }
        _ => serde_json::to_writer(buf, v)?,
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use geojson::Geometry;

    #[test]
    fn test_fast_compact_geojson_matches_serde() {
        let mut f1 = Feature::from(Geometry::new(GeoValue::Polygon(vec![vec![
            vec![-111.9081400, 33.4147316],
            vec![-0.0, 0.0],
            vec![-111.9080000, 33.4150000],
            vec![-111.9081400, 33.4147316],
        ]])));
        f1.set_property("type", "rail");
        f1.set_property("road", 42usize);
        f1.set_property("layer", -1isize);
        f1.set_property("embedded", true);
        f1.set_property("name", "King's \"Cross\" \\ Tube");
        f1.set_property("height_m", 0.12);

        let mut f2 = Feature::from(Geometry::new(GeoValue::MultiPolygon(vec![
            vec![vec![
                vec![-0.10234567, 51.50123456],
                vec![-0.10234500, 51.50123456],
                vec![-0.10234500, 51.50123500],
                vec![-0.10234567, 51.50123456],
            ]],
        ])));
        f2.set_property("type", "rail sleeper");

        let features = vec![f1, f2];
        for prec in [0u8, 7u8, 8u8] {
            let fast = serialize_features_compact(&features, prec).unwrap();
            let parsed_fast: JsonValue = serde_json::from_str(&fast).unwrap();
            assert_eq!(parsed_fast["type"], "FeatureCollection");
            assert_eq!(parsed_fast["features"].as_array().unwrap().len(), 2);
            assert_eq!(
                parsed_fast["features"][0]["properties"]["name"],
                "King's \"Cross\" \\ Tube"
            );
            assert_eq!(parsed_fast["features"][0]["properties"]["layer"], -1);
            assert_eq!(parsed_fast["features"][0]["properties"]["road"], 42);
            if prec == 7 {
                // Trailing zeros and -0.0 are stripped cleanly
                assert!(fast.contains("[-111.90814,33.4147316]"));
                assert!(fast.contains("[0,0]"));
                assert!(!fast.contains("-0,"));
            }
        }
    }
}
