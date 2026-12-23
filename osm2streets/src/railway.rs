use abstutil::Tags;
use serde::{Deserialize, Serialize};

/// Classification of an OSM `railway=*` way (or `embedded_rails=*` tag on a street).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum RailwayKind {
    /// Streetcar / tramway (`railway=tram`).
    Tram,
    /// Light rail transit (`railway=light_rail`).
    LightRail,
    /// Mainline / commuter / freight railway (`railway=rail`).
    Rail,
    /// Underground / elevated rapid transit (`railway=subway`).
    Subway,
    /// Narrow-gauge railway (`railway=narrow_gauge`).
    NarrowGauge,
    /// Single-beam monorail (`railway=monorail`).
    Monorail,
    /// Cable-hauled funicular (`railway=funicular`).
    Funicular,
    /// Heritage / preserved railway (`railway=preserved`).
    Preserved,
    /// Miniature railway (`railway=miniature`).
    Miniature,
}

impl RailwayKind {
    pub fn from_osm_value(val: &str) -> Option<Self> {
        match val {
            "tram" => Some(Self::Tram),
            "light_rail" => Some(Self::LightRail),
            "rail" => Some(Self::Rail),
            "subway" => Some(Self::Subway),
            "narrow_gauge" => Some(Self::NarrowGauge),
            "monorail" => Some(Self::Monorail),
            "funicular" => Some(Self::Funicular),
            "preserved" => Some(Self::Preserved),
            "miniature" => Some(Self::Miniature),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tram => "tram",
            Self::LightRail => "light_rail",
            Self::Rail => "rail",
            Self::Subway => "subway",
            Self::NarrowGauge => "narrow_gauge",
            Self::Monorail => "monorail",
            Self::Funicular => "funicular",
            Self::Preserved => "preserved",
            Self::Miniature => "miniature",
        }
    }

    /// Standard track gauge in metres when OSM does not tag `gauge=*`.
    pub fn default_gauge_meters(self) -> f64 {
        match self {
            Self::Tram | Self::LightRail | Self::Rail | Self::Subway | Self::Preserved => 1.435,
            Self::NarrowGauge | Self::Funicular => 1.0,
            Self::Monorail => 0.85,
            Self::Miniature => 0.381,
        }
    }

    /// Typical single-track bed width in metres.
    pub fn default_bed_width_meters(self) -> f64 {
        match self {
            Self::Tram => 2.5,
            Self::LightRail => 3.0,
            Self::Rail | Self::Preserved => 3.6,
            Self::Subway => 3.2,
            Self::NarrowGauge => 2.6,
            Self::Monorail => 1.6,
            Self::Funicular => 2.4,
            Self::Miniature => 1.2,
        }
    }

    pub fn is_streetcar(self) -> bool {
        matches!(self, Self::Tram)
    }
}

/// How a railway is electrified, parsed from OSM `electrified=*`.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
pub enum RailwayElectrification {
    /// Overhead catenary / contact wire (`electrified=contact_line`).
    ContactLine,
    /// Ground-level third rail (`electrified=rail`).
    ThirdRail,
    /// Third + fourth rail system, e.g. London Underground (`electrified=4th_rail`).
    FourthRail,
    /// Conduit / ground-level power supply (`electrified=ground-level_power_supply`).
    GroundLevel,
    /// Explicitly non-electrified (`electrified=no`).
    None,
}

impl RailwayElectrification {
    pub fn from_osm_value(val: &str) -> Option<Self> {
        // Handle multi-value tags like `contact_line;rail` by preferring conductor rails when present
        // (since they render directly on the track bed), or contact line otherwise.
        let mut has_contact = false;
        for part in val.split(';').map(str::trim) {
            match part {
                "4th_rail" => return Some(Self::FourthRail),
                "rail" | "3rd_rail" => return Some(Self::ThirdRail),
                "ground-level_power_supply" => return Some(Self::GroundLevel),
                "contact_line" | "yes" => has_contact = true,
                "no" => return Some(Self::None),
                _ => {}
            }
        }
        if has_contact {
            Some(Self::ContactLine)
        } else {
            None
        }
    }
}

/// Surface / track bed material for rendering railways accurately.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
pub enum RailwaySurface {
    /// Crushed stone ballast with sleepers/ties.
    Ballast,
    /// Paved street surface with flush grooved rails (streetcars/trams).
    Paved,
    /// Grassy tram / light-rail track (`surface=grass`).
    Grass,
    /// Slab track / concrete deck.
    ConcreteSlab,
    /// Bridge or viaduct deck.
    BridgeDeck,
}

/// Structured railway metadata extracted from OSM tags on a `Road`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RailwayInfo {
    pub kind: RailwayKind,
    /// Track gauge in metres (e.g. 1.435 for standard gauge).
    pub gauge_meters: f64,
    /// Whether rails are embedded flush in pavement (common for streetcars).
    pub embedded: bool,
    /// Track bed surface style.
    pub surface: RailwaySurface,
    /// Electrification system, if tagged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub electrification: Option<RailwayElectrification>,
    /// Number of parallel tracks represented by this single OSM way (from `tracks=*`, default 1).
    pub tracks: u8,
    pub is_tunnel: bool,
    pub is_bridge: bool,
    /// Optional `service=*` classification (e.g. `siding`, `yard`, `crossover`, `spur`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
}

impl RailwayInfo {
    /// Parses railway metadata from an OSM way's tags, returning `None` if this is not a railway way.
    pub fn from_osm_tags(tags: &Tags) -> Option<Self> {
        let kind = tags
            .get("railway")
            .and_then(|v| RailwayKind::from_osm_value(v))?;

        let gauge_meters = tags
            .get("gauge")
            .and_then(|v| parse_gauge_meters(v))
            .unwrap_or_else(|| kind.default_gauge_meters());

        let is_tunnel = tags
            .get("tunnel")
            .is_some_and(|v| !v.is_empty() && v != "no");
        let is_bridge = tags
            .get("bridge")
            .is_some_and(|v| !v.is_empty() && v != "no");

        let surface_tag = tags.get("surface").map(String::as_str);
        let embedded_tag = tags.get("embedded").map(String::as_str);

        let embedded = match embedded_tag {
            Some("yes" | "true") => true,
            Some("no" | "false") => false,
            _ => {
                // Trams tagged with paved surfaces or running at street grade without ballast
                // are typically embedded streetcar tracks.
                matches!(
                    surface_tag,
                    Some("asphalt" | "cobblestone" | "sett" | "paving_stones" | "paved")
                ) || (kind == RailwayKind::Tram
                    && !matches!(surface_tag, Some("grass" | "gravel" | "ballast"))
                    && !is_bridge)
            }
        };

        let surface = if is_bridge {
            RailwaySurface::BridgeDeck
        } else if matches!(surface_tag, Some("grass" | "turf")) {
            RailwaySurface::Grass
        } else if embedded {
            RailwaySurface::Paved
        } else if matches!(surface_tag, Some("concrete" | "concrete:plates"))
            || kind == RailwayKind::Subway
            || is_tunnel
        {
            RailwaySurface::ConcreteSlab
        } else {
            RailwaySurface::Ballast
        };

        let electrification = tags
            .get("electrified")
            .and_then(|v| RailwayElectrification::from_osm_value(v));

        let tracks = tags
            .get("tracks")
            .and_then(|v| v.parse::<u8>().ok())
            .map(|n| n.clamp(1, 8))
            .unwrap_or(1);

        let service = tags.get("service").cloned();

        Some(Self {
            kind,
            gauge_meters,
            embedded,
            surface,
            electrification,
            tracks,
            is_tunnel,
            is_bridge,
            service,
        })
    }
}

/// Parses `embedded_rails=*` on a regular highway way (e.g. `embedded_rails=tram`).
pub fn parse_embedded_rails(tags: &Tags) -> Option<RailwayKind> {
    if tags.contains_key("railway") {
        return None;
    }
    tags.get("embedded_rails").and_then(|val| {
        if val == "yes" {
            Some(RailwayKind::Tram)
        } else {
            RailwayKind::from_osm_value(val)
        }
    })
}

/// Metadata for a rail / tram / light-rail boarding platform way (`railway=platform` or
/// `public_transport=platform` serving a rail mode).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RailwayPlatformInfo {
    pub kind: RailwayKind,
    pub tactile_paving: bool,
    pub has_shelter: bool,
}

impl RailwayPlatformInfo {
    pub fn from_osm_tags(tags: &Tags) -> Option<Self> {
        let is_rail_platform = tags.is("railway", "platform")
            || (tags.is("public_transport", "platform")
                && (tags.is("tram", "yes")
                    || tags.is("light_rail", "yes")
                    || tags.is("train", "yes")
                    || tags.is("subway", "yes")
                    || tags.is("rail", "yes")
                    || tags.is("monorail", "yes")));
        if !is_rail_platform {
            return None;
        }
        let kind = if tags.is("tram", "yes") {
            RailwayKind::Tram
        } else if tags.is("light_rail", "yes") {
            RailwayKind::LightRail
        } else if tags.is("subway", "yes") {
            RailwayKind::Subway
        } else if tags.is("monorail", "yes") {
            RailwayKind::Monorail
        } else {
            RailwayKind::Rail
        };
        let tactile_paving = tags.is("tactile_paving", "yes");
        let has_shelter = tags.is("shelter", "yes") || tags.is("covered", "yes");
        Some(Self {
            kind,
            tactile_paving,
            has_shelter,
        })
    }
}

/// A streetcar stop, light-rail station, or railway halt/station node extracted from OSM.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RailwayStop {
    pub pt: geom::Pt2D,
    pub kind: RailwayKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ref_code: Option<String>,
    pub is_station: bool,
}

impl RailwayStop {
    pub fn from_osm_node_tags(pt: geom::Pt2D, tags: &Tags) -> Option<Self> {
        let railway = tags.get("railway").map(String::as_str);
        let (kind, is_station) = match railway {
            Some("tram_stop") => (RailwayKind::Tram, false),
            Some("station") => {
                let k = match tags.get("station").map(String::as_str) {
                    Some("light_rail") => RailwayKind::LightRail,
                    Some("subway") => RailwayKind::Subway,
                    Some("tram") => RailwayKind::Tram,
                    Some("monorail") => RailwayKind::Monorail,
                    _ if tags.is("light_rail", "yes") => RailwayKind::LightRail,
                    _ if tags.is("subway", "yes") => RailwayKind::Subway,
                    _ if tags.is("tram", "yes") => RailwayKind::Tram,
                    _ => RailwayKind::Rail,
                };
                (k, true)
            }
            Some("halt") => {
                let k = if tags.is("light_rail", "yes") {
                    RailwayKind::LightRail
                } else if tags.is("tram", "yes") {
                    RailwayKind::Tram
                } else {
                    RailwayKind::Rail
                };
                (k, false)
            }
            Some("stop") => {
                let k = if tags.is("tram", "yes") {
                    RailwayKind::Tram
                } else if tags.is("light_rail", "yes") {
                    RailwayKind::LightRail
                } else if tags.is("subway", "yes") {
                    RailwayKind::Subway
                } else if tags.is("train", "yes") || tags.is("rail", "yes") {
                    RailwayKind::Rail
                } else {
                    return None;
                };
                (k, false)
            }
            _ => return None,
        };
        Some(Self {
            pt,
            kind,
            name: tags.get("name").cloned(),
            ref_code: tags.get("ref").cloned(),
            is_station,
        })
    }
}

/// Parses OSM `gauge=*` (in millimetres, possibly semicolon-delimited like `1435;1000`) into metres.
pub fn parse_gauge_meters(raw: &str) -> Option<f64> {
    for part in raw.split(';').map(str::trim) {
        if let Ok(mm) = part.parse::<f64>() {
            if mm > 0.0 {
                // OSM gauge is in mm (e.g. 1435); handle rare metre values like 1.435 safely.
                let m = if mm > 10.0 { mm / 1000.0 } else { mm };
                return Some(m.clamp(0.25, 2.5));
            }
        }
        match part {
            "standard" => return Some(1.435),
            "broad" => return Some(1.600),
            "narrow" => return Some(1.000),
            _ => {}
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_gauge_meters() {
        assert!((parse_gauge_meters("1435").unwrap() - 1.435).abs() < 1e-6);
        assert!((parse_gauge_meters("1495").unwrap() - 1.495).abs() < 1e-6);
        assert!((parse_gauge_meters("1000").unwrap() - 1.0).abs() < 1e-6);
        assert!((parse_gauge_meters("1435;1000").unwrap() - 1.435).abs() < 1e-6);
        assert!((parse_gauge_meters("standard").unwrap() - 1.435).abs() < 1e-6);
        assert_eq!(parse_gauge_meters("unknown"), None);
    }

    #[test]
    fn test_railway_info_streetcar() {
        let mut tags = Tags::empty();
        tags.insert("railway", "tram");
        tags.insert("embedded", "yes");
        tags.insert("gauge", "1435");
        tags.insert("electrified", "contact_line");
        let info = RailwayInfo::from_osm_tags(&tags).unwrap();
        assert_eq!(info.kind, RailwayKind::Tram);
        assert!(info.embedded);
        assert_eq!(info.surface, RailwaySurface::Paved);
        assert_eq!(
            info.electrification,
            Some(RailwayElectrification::ContactLine)
        );
        assert!((info.gauge_meters - 1.435).abs() < 1e-6);
    }

    #[test]
    fn test_railway_info_heavy_rail_viaduct() {
        let mut tags = Tags::empty();
        tags.insert("railway", "rail");
        tags.insert("bridge", "viaduct");
        tags.insert("electrified", "rail");
        tags.insert("gauge", "1435");
        tags.insert("tracks", "4");
        let info = RailwayInfo::from_osm_tags(&tags).unwrap();
        assert_eq!(info.kind, RailwayKind::Rail);
        assert!(!info.embedded);
        assert!(info.is_bridge);
        assert_eq!(info.surface, RailwaySurface::BridgeDeck);
        assert_eq!(info.electrification, Some(RailwayElectrification::ThirdRail));
        assert_eq!(info.tracks, 4);
    }
}
