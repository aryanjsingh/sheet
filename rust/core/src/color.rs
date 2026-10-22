//! Color normalization. Unsupported CSS color functions remain intact, never clipped.
use crate::{number, parse_number, re};
#[derive(Clone, Copy)]
pub(crate) struct Color {
    pub rgb: Option<[f64; 3]>,
    pub lab: Option<[f64; 3]>,
    pub alpha: f64,
}
fn component(v: &str, scale: f64) -> Option<f64> {
    Some(parse_number(v)? * if v.ends_with('%') { scale / 100.0 } else { 1.0 })
}
pub(crate) fn angle(v: &str) -> Option<f64> {
    Some(
        parse_number(v)?
            * if v.ends_with("turn") {
                360.0
            } else if v.ends_with("grad") {
                0.9
            } else if v.ends_with("rad") {
                180.0 / std::f64::consts::PI
            } else {
                1.0
            },
    )
}
pub(crate) fn parse(value: &str) -> Option<Color> {
    let v = value.trim().to_ascii_lowercase();
    if v == "transparent" {
        return Some(Color {
            rgb: Some([0.0; 3]),
            lab: None,
            alpha: 0.0,
        });
    }
    let named = named(&v);
    let hex = v.strip_prefix('#').or(named);
    if let Some(h) = hex {
        let h = if h.len() == 3 || h.len() == 4 {
            h.chars().flat_map(|c| [c, c]).collect::<String>()
        } else {
            h.to_owned()
        };
        if (h.len() != 6 && h.len() != 8) || !h.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let byte = |i| {
            u8::from_str_radix(&h[i..i + 2], 16)
                .ok()
                .map(|x| x as f64 / 255.0)
        };
        return Some(Color {
            rgb: Some([byte(0)?, byte(2)?, byte(4)?]),
            lab: None,
            alpha: if h.len() == 8 { byte(6)? } else { 1.0 },
        });
    }
    let cap = re!(r"^(rgba?|hsla?|oklab|oklch)\((.*)\)$").captures(&v)?;
    let args: Vec<_> = cap[2]
        .split(|c: char| c.is_whitespace() || c == ',' || c == '/')
        .filter(|s| !s.is_empty())
        .collect();
    if !(3..=4).contains(&args.len())
        || args
            .iter()
            .any(|x| !re!(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:%|deg|rad|grad|turn)?$").is_match(x))
    {
        return None;
    }
    let alpha = args
        .get(3)
        .map(|v| component(v, 1.0))
        .unwrap_or(Some(1.0))?
        .clamp(0.0, 1.0);
    let mut out = Color {
        rgb: None,
        lab: None,
        alpha,
    };
    if cap[1].starts_with("rgb") {
        out.rgb = Some(
            [
                component(args[0], 255.0)? / 255.0,
                component(args[1], 255.0)? / 255.0,
                component(args[2], 255.0)? / 255.0,
            ]
            .map(|n| n.clamp(0.0, 1.0)),
        );
    } else if cap[1].starts_with("hsl") {
        let h = angle(args[0])?.rem_euclid(360.0);
        let s = component(args[1], 1.0)?.clamp(0.0, 1.0);
        let l = component(args[2], 1.0)?.clamp(0.0, 1.0);
        let f = |n: f64| {
            let k = (n + h / 30.0) % 12.0;
            l - s * l.min(1.0 - l) * (-1.0_f64).max((k - 3.0).min(9.0 - k).min(1.0))
        };
        out.rgb = Some([f(0.0), f(8.0), f(4.0)]);
    } else if &cap[1] == "oklab" {
        out.lab = Some([
            component(args[0], 1.0)?,
            component(args[1], 0.4)?,
            component(args[2], 0.4)?,
        ]);
    } else {
        let l = component(args[0], 1.0)?;
        let c = component(args[1], 0.4)?;
        let h = angle(args[2])?.to_radians();
        out.lab = Some([l, c * h.cos(), c * h.sin()]);
    }
    Some(out)
}
fn linear_rgb([l, a, b]: [f64; 3]) -> [f64; 3] {
    let x = (l + 0.3963377774 * a + 0.2158037573 * b).powi(3);
    let y = (l - 0.1055613458 * a - 0.0638541728 * b).powi(3);
    let z = (l - 0.0894841775 * a - 1.291485548 * b).powi(3);
    [
        4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z,
        -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z,
        -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z,
    ]
}
pub(crate) fn hex(value: &str) -> String {
    let Some(c) = parse(value) else {
        return value.into();
    };
    let rgb = if let Some(rgb) = c.rgb {
        rgb
    } else {
        let raw = linear_rgb(c.lab.unwrap());
        // Preserve wide gamut color syntax and precision instead of flattening to sRGB.
        if raw.iter().any(|v| *v < -0.001 || *v > 1.001) {
            return value.into();
        }
        raw.map(|n| {
            if n <= 0.0031308 {
                12.92 * n
            } else {
                1.055 * n.powf(1.0 / 2.4) - 0.055
            }
        })
    };
    let mut out = String::from("#");
    for n in rgb {
        out.push_str(&format!(
            "{:02X}",
            (n.clamp(0.0, 1.0) * 255.0).round() as u8
        ));
    }
    if c.alpha < 1.0 {
        out.push_str(&format!("{:02X}", (c.alpha * 255.0).round() as u8));
    }
    out
}
pub(crate) fn oklab(c: Color) -> String {
    let [l, a, b] = c.lab.unwrap_or_else(|| {
        let [r, g, b] = c.rgb.unwrap().map(|v| {
            if v <= 0.04045 {
                v / 12.92
            } else {
                ((v + 0.055) / 1.055).powf(2.4)
            }
        });
        let x = (0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b).cbrt();
        let y = (0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b).cbrt();
        let z = (0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b).cbrt();
        [
            0.2104542553 * x + 0.7936177850 * y - 0.0040720468 * z,
            1.9779984951 * x - 2.4285922050 * y + 0.4505937099 * z,
            0.0259040371 * x + 0.7827717662 * y - 0.8086757660 * z,
        ]
    });
    let ab = |v: f64| {
        if (v * 1000.0).round() == 0.0 {
            "0".into()
        } else {
            format!("{:.3}", (v * 1000.0).round() / 1000.0)
        }
    };
    format!(
        "oklab({}% {} {}{})",
        number((l * 1000.0).round() / 10.0),
        ab(a),
        ab(b),
        if c.alpha < 1.0 {
            format!(" / {}%", number((c.alpha * 1000.0).round() / 10.0))
        } else {
            String::new()
        }
    )
}

fn named(s: &str) -> Option<&'static str> {
    Some(match s {
        "aliceblue" => "f0f8ff",
        "antiquewhite" => "faebd7",
        "aqua" => "00ffff",
        "aquamarine" => "7fffd4",
        "azure" => "f0ffff",
        "beige" => "f5f5dc",
        "bisque" => "ffe4c4",
        "black" => "000000",
        "blanchedalmond" => "ffebcd",
        "blue" => "0000ff",
        "blueviolet" => "8a2be2",
        "brown" => "a52a2a",
        "burlywood" => "deb887",
        "cadetblue" => "5f9ea0",
        "chartreuse" => "7fff00",
        "chocolate" => "d2691e",
        "coral" => "ff7f50",
        "cornflowerblue" => "6495ed",
        "cornsilk" => "fff8dc",
        "crimson" => "dc143c",
        "cyan" => "00ffff",
        "darkblue" => "00008b",
        "darkcyan" => "008b8b",
        "darkgoldenrod" => "b8860b",
        "darkgray" => "a9a9a9",
        "darkgreen" => "006400",
        "darkgrey" => "a9a9a9",
        "darkkhaki" => "bdb76b",
        "darkmagenta" => "8b008b",
        "darkolivegreen" => "556b2f",
        "darkorange" => "ff8c00",
        "darkorchid" => "9932cc",
        "darkred" => "8b0000",
        "darksalmon" => "e9967a",
        "darkseagreen" => "8fbc8f",
        "darkslateblue" => "483d8b",
        "darkslategray" => "2f4f4f",
        "darkslategrey" => "2f4f4f",
        "darkturquoise" => "00ced1",
        "darkviolet" => "9400d3",
        "deeppink" => "ff1493",
        "deepskyblue" => "00bfff",
        "dimgray" => "696969",
        "dimgrey" => "696969",
        "dodgerblue" => "1e90ff",
        "firebrick" => "b22222",
        "floralwhite" => "fffaf0",
        "forestgreen" => "228b22",
        "fuchsia" => "ff00ff",
        "gainsboro" => "dcdcdc",
        "ghostwhite" => "f8f8ff",
        "gold" => "ffd700",
        "goldenrod" => "daa520",
        "gray" => "808080",
        "green" => "008000",
        "greenyellow" => "adff2f",
        "grey" => "808080",
        "honeydew" => "f0fff0",
        "hotpink" => "ff69b4",
        "indianred" => "cd5c5c",
        "indigo" => "4b0082",
        "ivory" => "fffff0",
        "khaki" => "f0e68c",
        "lavender" => "e6e6fa",
        "lavenderblush" => "fff0f5",
        "lawngreen" => "7cfc00",
        "lemonchiffon" => "fffacd",
        "lightblue" => "add8e6",
        "lightcoral" => "f08080",
        "lightcyan" => "e0ffff",
        "lightgoldenrodyellow" => "fafad2",
        "lightgray" => "d3d3d3",
        "lightgreen" => "90ee90",
        "lightgrey" => "d3d3d3",
        "lightpink" => "ffb6c1",
        "lightsalmon" => "ffa07a",
        "lightseagreen" => "20b2aa",
        "lightskyblue" => "87cefa",
        "lightslategray" => "778899",
        "lightslategrey" => "778899",
        "lightsteelblue" => "b0c4de",
        "lightyellow" => "ffffe0",
        "lime" => "00ff00",
        "limegreen" => "32cd32",
        "linen" => "faf0e6",
        "magenta" => "ff00ff",
        "maroon" => "800000",
        "mediumaquamarine" => "66cdaa",
        "mediumblue" => "0000cd",
        "mediumorchid" => "ba55d3",
        "mediumpurple" => "9370db",
        "mediumseagreen" => "3cb371",
        "mediumslateblue" => "7b68ee",
        "mediumspringgreen" => "00fa9a",
        "mediumturquoise" => "48d1cc",
        "mediumvioletred" => "c71585",
        "midnightblue" => "191970",
        "mintcream" => "f5fffa",
        "mistyrose" => "ffe4e1",
        "moccasin" => "ffe4b5",
        "navajowhite" => "ffdead",
        "navy" => "000080",
        "oldlace" => "fdf5e6",
        "olive" => "808000",
        "olivedrab" => "6b8e23",
        "orange" => "ffa500",
        "orangered" => "ff4500",
        "orchid" => "da70d6",
        "palegoldenrod" => "eee8aa",
        "palegreen" => "98fb98",
        "paleturquoise" => "afeeee",
        "palevioletred" => "db7093",
        "papayawhip" => "ffefd5",
        "peachpuff" => "ffdab9",
        "peru" => "cd853f",
        "pink" => "ffc0cb",
        "plum" => "dda0dd",
        "powderblue" => "b0e0e6",
        "purple" => "800080",
        "rebeccapurple" => "663399",
        "red" => "ff0000",
        "rosybrown" => "bc8f8f",
        "royalblue" => "4169e1",
        "saddlebrown" => "8b4513",
        "salmon" => "fa8072",
        "sandybrown" => "f4a460",
        "seagreen" => "2e8b57",
        "seashell" => "fff5ee",
        "sienna" => "a0522d",
        "silver" => "c0c0c0",
        "skyblue" => "87ceeb",
        "slateblue" => "6a5acd",
        "slategray" => "708090",
        "slategrey" => "708090",
        "snow" => "fffafa",
        "springgreen" => "00ff7f",
        "steelblue" => "4682b4",
        "tan" => "d2b48c",
        "teal" => "008080",
        "thistle" => "d8bfd8",
        "tomato" => "ff6347",
        "turquoise" => "40e0d0",
        "violet" => "ee82ee",
        "wheat" => "f5deb3",
        "white" => "ffffff",
        "whitesmoke" => "f5f5f5",
        "yellow" => "ffff00",
        "yellowgreen" => "9acd32",
        _ => return None,
    })
}
