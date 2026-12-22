use std::path::{Path, PathBuf};
use std::time::Instant;

use abstutil::Timer;
use anyhow::Result;
use geom::LonLat;
use osm2streets::{Filter, MapConfig, RailwayLod, RailwayRenderOptions, Transformation};
use serde_json::Value;

const DEFAULT_AREAS: &[&str] = &[
    "tempe_split",
    "seattle_triangle",
    "tempe_light_rail",
    "leeds_cycleway",
    "oneway_loop",
    "st_georges_cycletrack",
];

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let mut out_dir = PathBuf::from("/tmp/osm2streets_railways_eval");
    let mut areas: Vec<String> = Vec::new();
    let mut iters: usize = 5;
    let mut include_tunnels = false;
    let mut include_embedded = true;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--out" => {
                i += 1;
                out_dir = PathBuf::from(&args[i]);
            }
            "--iters" => {
                i += 1;
                iters = args[i].parse()?;
            }
            "--include-tunnels" => include_tunnels = true,
            "--no-embedded" => include_embedded = false,
            other => areas.push(other.to_string()),
        }
        i += 1;
    }
    if areas.is_empty() {
        areas = DEFAULT_AREAS.iter().map(|s| s.to_string()).collect();
    }

    std::fs::create_dir_all(&out_dir)?;

    println!(
        "| Area | Rail Roads | Mode | Features | Polygons | Vertices | JSON KB | Features ms | Ser ms | Total ms |"
    );
    println!("|---|---:|---|---:|---:|---:|---:|---:|---:|---:|");

    for area in &areas {
        let src_dir = Path::new("tests/src").join(area);
        let osm_path = src_dir.join("input.osm");
        if !osm_path.exists() {
            eprintln!("Skipping {area}: missing {}", osm_path.display());
            continue;
        }
        let boundary_path = src_dir.join("boundary.json");
        let clip_pts = if boundary_path.exists() {
            Some(LonLat::read_geojson_polygon(
                boundary_path.to_str().unwrap(),
            )?)
        } else {
            None
        };

        let mut cfg = MapConfig::with_all_railways();
        cfg.include_underground_railways = include_tunnels;

        let mut timer = Timer::throwaway();
        let (mut streets, _) = streets_reader::osm_to_street_network(
            &std::fs::read(&osm_path)?,
            clip_pts,
            cfg,
            &mut timer,
        )?;
        streets.apply_transformations(Transformation::standard_for_clipped_areas(), &mut timer);

        let rail_roads = streets.roads.values().filter(|r| r.is_railway()).count();
        let area_out = out_dir.join(area);
        std::fs::create_dir_all(&area_out)?;

        std::fs::write(
            area_out.join("network.geojson"),
            streets.to_geojson(&Filter::All)?,
        )?;
        std::fs::write(
            area_out.join("lane_polygons.geojson"),
            streets.to_lane_polygons_geojson(&Filter::All)?,
        )?;
        std::fs::write(
            area_out.join("lane_markings.geojson"),
            streets.to_lane_markings_geojson(&Filter::All)?,
        )?;
        std::fs::write(
            area_out.join("intersection_markings.geojson"),
            streets.to_intersection_markings_geojson(&Filter::All)?,
        )?;

        let configs: Vec<(&str, RailwayRenderOptions, bool)> = vec![
            ("low", RailwayRenderOptions::for_lod(RailwayLod::Low), true),
            ("medium", RailwayRenderOptions::for_lod(RailwayLod::Medium), true),
            ("high", RailwayRenderOptions::for_lod(RailwayLod::High), true),
            ("closeup_3d", RailwayRenderOptions::world_3d(), true),
            (
                "cartographic_dash",
                RailwayRenderOptions::cartographic(RailwayLod::Medium),
                true,
            ),
            (
                "cartographic_ticks",
                RailwayRenderOptions::cartographic_ticks(RailwayLod::Medium),
                true,
            ),
            (
                "transit_map",
                RailwayRenderOptions::transit_map(RailwayLod::High),
                true,
            ),
            ("high-unbatched", {
                let mut o = RailwayRenderOptions::for_lod(RailwayLod::High);
                o.batch_multi_polygons = false;
                o
            }, false),
        ];

        for (label, mut opts, save_geojson) in configs {
            opts.include_tunnels = include_tunnels;
            opts.include_embedded_on_roads = include_embedded;

            // Warmup + measure feature generation
            let t0 = Instant::now();
            let mut feat_count = 0;
            for _ in 0..iters {
                let feats = streets.railway_features(&Filter::All, &opts)?;
                feat_count = feats.len();
            }
            let feat_ms = t0.elapsed().as_secs_f64() * 1000.0 / iters as f64;

            // Measure full GeoJSON generation
            let t1 = Instant::now();
            let mut gj = String::new();
            for _ in 0..iters {
                gj = streets.to_railways_geojson(&Filter::All, &opts)?;
            }
            let total_ms = t1.elapsed().as_secs_f64() * 1000.0 / iters as f64;

            let (polys, verts) = count_geojson_geometry(&gj)?;
            let kb = gj.len() as f64 / 1024.0;
            let ser_ms = (total_ms - feat_ms).max(0.0);

            println!(
                "| {area} | {rail_roads} | {label} | {feat_count} | {polys} | {verts} | {kb:.1} | {feat_ms:.3} | {ser_ms:.3} | {total_ms:.3} |"
            );

            if save_geojson {
                std::fs::write(area_out.join(format!("railways_{label}.geojson")), gj)?;
            }
        }
    }

    Ok(())
}

fn count_geojson_geometry(gj: &str) -> Result<(usize, usize)> {
    let val: Value = serde_json::from_str(gj)?;
    let mut polys = 0usize;
    let mut verts = 0usize;
    if let Some(features) = val.get("features").and_then(|v| v.as_array()) {
        for f in features {
            let Some(geom) = f.get("geometry") else {
                continue;
            };
            let gtype = geom.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let Some(coords) = geom.get("coordinates").and_then(|v| v.as_array()) else {
                continue;
            };
            match gtype {
                "Polygon" => {
                    polys += 1;
                    for ring in coords {
                        if let Some(pts) = ring.as_array() {
                            verts += pts.len();
                        }
                    }
                }
                "MultiPolygon" => {
                    polys += coords.len();
                    for poly in coords {
                        if let Some(rings) = poly.as_array() {
                            for ring in rings {
                                if let Some(pts) = ring.as_array() {
                                    verts += pts.len();
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
    Ok((polys, verts))
}
