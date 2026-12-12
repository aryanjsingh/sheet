//! The editor surface is ordinary, sanitized HTML/SVG laid out by the browser.
//! Only its camera and interaction overlays are transformed; mutations go through
//! the shared API so undo, revisions, and collaboration have one source of truth.

mod geometry {
    pub const MIN_ZOOM: f64 = 0.001;
    pub const MAX_ZOOM: f64 = 64.0;

    /// CSS computed lengths use px, but imported positions can be numbers or
    /// other units. Like parseFloat, stop at the unit without treating `em` as
    /// an incomplete exponent; reject non-finite and non-numeric values.
    pub fn css_number(value: &str) -> Option<f64> {
        let value = value.trim_start();
        let bytes = value.as_bytes();
        let mut end = 0;
        if bytes.first().is_some_and(|b| matches!(b, b'+' | b'-')) {
            end += 1;
        }
        let start = end;
        while bytes.get(end).is_some_and(u8::is_ascii_digit) {
            end += 1;
        }
        if bytes.get(end) == Some(&b'.') {
            end += 1;
            while bytes.get(end).is_some_and(u8::is_ascii_digit) {
                end += 1;
            }
        }
        if end == start || (end == start + 1 && bytes.get(start) == Some(&b'.')) {
            return None;
        }
        if bytes.get(end).is_some_and(|b| matches!(b, b'e' | b'E')) {
            let mut exponent = end + 1;
            if bytes
                .get(exponent)
                .is_some_and(|b| matches!(b, b'+' | b'-'))
            {
                exponent += 1;
            }
            let digits = exponent;
            while bytes.get(exponent).is_some_and(u8::is_ascii_digit) {
                exponent += 1;
            }
            if exponent > digits {
                end = exponent;
            }
        }
        value[..end].parse::<f64>().ok().filter(|n| n.is_finite())
    }

    #[derive(Clone, Copy, Debug, Default, PartialEq)]
    pub struct Point {
        pub x: f64,
        pub y: f64,
    }
    impl Point {
        pub fn distance(self, other: Self) -> f64 {
            (self.x - other.x).hypot(self.y - other.y)
        }
    }
    #[derive(Clone, Copy, Debug, Default, PartialEq)]
    pub struct Rect {
        pub x: f64,
        pub y: f64,
        pub w: f64,
        pub h: f64,
    }
    impl Rect {
        pub fn right(self) -> f64 {
            self.x + self.w
        }
        pub fn bottom(self) -> f64 {
            self.y + self.h
        }
        pub fn center(self) -> Point {
            Point {
                x: self.x + self.w / 2.0,
                y: self.y + self.h / 2.0,
            }
        }
        pub fn intersects(self, other: Self) -> bool {
            self.x < other.right()
                && self.right() > other.x
                && self.y < other.bottom()
                && self.bottom() > other.y
        }
    }
    #[derive(Clone, Copy, Debug, PartialEq)]
    pub struct Camera {
        pub x: f64,
        pub y: f64,
        pub zoom: f64,
    }
    impl Default for Camera {
        fn default() -> Self {
            Self {
                x: 80.0,
                y: 80.0,
                zoom: 0.5,
            }
        }
    }
    impl Camera {
        pub fn world(self, screen: Point) -> Point {
            Point {
                x: (screen.x - self.x) / self.zoom,
                y: (screen.y - self.y) / self.zoom,
            }
        }
        pub fn screen(self, world: Point) -> Point {
            Point {
                x: world.x * self.zoom + self.x,
                y: world.y * self.zoom + self.y,
            }
        }
        pub fn zoom_at(self, requested: f64, anchor: Point) -> Self {
            if !requested.is_finite() || !anchor.x.is_finite() || !anchor.y.is_finite() {
                return self;
            }
            let zoom = requested.clamp(MIN_ZOOM, MAX_ZOOM);
            let ratio = zoom / self.zoom;
            Self {
                x: anchor.x - (anchor.x - self.x) * ratio,
                y: anchor.y - (anchor.y - self.y) * ratio,
                zoom,
            }
        }
        pub fn recenter(self, before: Rect, after: Rect) -> Self {
            Self {
                x: self.x + (after.w - before.w) / 2.0,
                y: self.y + (after.h - before.h) / 2.0,
                ..self
            }
        }
    }
    pub fn union(rects: impl IntoIterator<Item = Rect>) -> Option<Rect> {
        rects
            .into_iter()
            .filter(|r| [r.x, r.y, r.w, r.h].iter().all(|n| n.is_finite()))
            .reduce(|a, b| {
                let x = a.x.min(b.x);
                let y = a.y.min(b.y);
                Rect {
                    x,
                    y,
                    w: a.right().max(b.right()) - x,
                    h: a.bottom().max(b.bottom()) - y,
                }
            })
    }
    /// Centres `bounds` in `area`. `dock` is the height the tool dock covers at the bottom; artwork
    /// tall enough to reach it shrinks and moves up, leaving room for the selection's size badge.
    pub fn fit(bounds: Rect, area: Rect, dock: f64) -> Camera {
        let pad = 48.0_f64.min(area.w / 4.0).min(area.h / 4.0).max(0.0);
        let bottom = if dock > 0.0 { pad.max(dock + 36.0) } else { pad };
        let zoom = 1.0_f64
            .min((area.w - pad * 2.0).max(1.0) / bounds.w.max(1.0))
            .min((area.h - pad * 2.0 - 24.0).max(1.0) / bounds.h.max(1.0))
            .min((area.h - pad - bottom).max(1.0) / bounds.h.max(1.0))
            .max(MIN_ZOOM);
        let height = bounds.h * zoom;
        let top = ((area.h - height) / 2.0).min((area.h - bottom - height).max(pad));
        Camera {
            zoom,
            x: (area.w - bounds.w * zoom) / 2.0 - bounds.x * zoom,
            y: top - bounds.y * zoom,
        }
    }
    pub fn draw_rect(start: Point, mut end: Point, square: bool, centered: bool) -> Rect {
        if square {
            let side = (end.x - start.x).abs().max((end.y - start.y).abs());
            end.x = start.x + if end.x < start.x { -side } else { side };
            end.y = start.y + if end.y < start.y { -side } else { side };
        }
        let w = (end.x - start.x).abs();
        let h = (end.y - start.y).abs();
        if centered {
            Rect {
                x: start.x - w,
                y: start.y - h,
                w: w * 2.0,
                h: h * 2.0,
            }
        } else {
            Rect {
                x: start.x.min(end.x),
                y: start.y.min(end.y),
                w,
                h,
            }
        }
    }
    pub fn resize(start: Rect, delta: Point, handle: &str, aspect: bool, movable: bool) -> Rect {
        let horizontal = handle.contains('e') || handle.contains('w');
        let vertical = handle.contains('n') || handle.contains('s');
        let mut w = if handle.contains('e') {
            start.w + delta.x
        } else if handle.contains('w') {
            start.w - delta.x
        } else {
            start.w
        };
        let mut h = if handle.contains('s') {
            start.h + delta.y
        } else if handle.contains('n') {
            start.h - delta.y
        } else {
            start.h
        };
        if aspect && horizontal && vertical && start.w > 0.0 && start.h > 0.0 {
            let sx = w / start.w;
            let sy = h / start.h;
            let scale = if (sx - 1.0).abs() >= (sy - 1.0).abs() {
                sx
            } else {
                sy
            };
            let scale = scale.max(1.0 / start.w).max(1.0 / start.h);
            w = start.w * scale;
            h = start.h * scale;
        }
        w = w.round().max(1.0);
        h = h.round().max(1.0);
        Rect {
            x: if movable && handle.contains('w') {
                start.right() - w
            } else {
                start.x
            },
            y: if movable && handle.contains('n') {
                start.bottom() - h
            } else {
                start.y
            },
            w,
            h,
        }
    }
    /// Choose the closest insertion boundary in screen space. This also works
    /// for wrapped rows/grid cells and reverses DOM before/after for reverse flex.
    pub fn reorder(
        rects: &[Rect],
        point: Point,
        column: bool,
        reverse: bool,
    ) -> Option<(usize, bool)> {
        rects
            .iter()
            .enumerate()
            .map(|(i, r)| {
                let center = r.center();
                let primary = if column {
                    point.y - center.y
                } else {
                    point.x - center.x
                };
                let cross = if column {
                    (r.x - point.x).max(0.0).max(point.x - r.right())
                } else {
                    (r.y - point.y).max(0.0).max(point.y - r.bottom())
                };
                (i, (primary < 0.0) != reverse, primary.abs() + cross * 2.0)
            })
            .min_by(|a, b| a.2.total_cmp(&b.2))
            .map(|(i, b, _)| (i, b))
    }
    #[derive(Clone, Copy, Debug, PartialEq)]
    pub struct PenPoint {
        pub at: Point,
        pub out: Option<Point>,
    }
    fn number(n: f64) -> String {
        let n = (n * 100.0).round() / 100.0;
        if n == 0.0 {
            "0".into()
        } else {
            n.to_string()
        }
    }
    pub fn pen_path(points: &[PenPoint], closed: bool) -> String {
        let Some(first) = points.first() else {
            return String::new();
        };
        let mut d = format!("M{} {}", number(first.at.x), number(first.at.y));
        let mut segment = |a: PenPoint, b: PenPoint| {
            if a.out.is_some() || b.out.is_some() {
                let c1 = a.out.unwrap_or(a.at);
                let c2 = b
                    .out
                    .map(|o| Point {
                        x: 2.0 * b.at.x - o.x,
                        y: 2.0 * b.at.y - o.y,
                    })
                    .unwrap_or(b.at);
                d.push_str(&format!(
                    " C{} {} {} {} {} {}",
                    number(c1.x),
                    number(c1.y),
                    number(c2.x),
                    number(c2.y),
                    number(b.at.x),
                    number(b.at.y)
                ));
            } else {
                d.push_str(&format!(" L{} {}", number(b.at.x), number(b.at.y)));
            }
        };
        for pair in points.windows(2) {
            segment(pair[0], pair[1]);
        }
        if closed && points.len() > 2 {
            segment(*points.last().unwrap(), *first);
            d.push_str(" Z");
        }
        d
    }
    pub fn pen_bounds(points: &[PenPoint]) -> Option<Rect> {
        let points = points.iter().flat_map(|p| {
            let mut out = vec![p.at];
            if let Some(q) = p.out {
                out.push(q);
                out.push(Point {
                    x: p.at.x * 2.0 - q.x,
                    y: p.at.y * 2.0 - q.y,
                });
            }
            out
        });
        let r = union(points.map(|p| Rect {
            x: p.x,
            y: p.y,
            w: 0.0,
            h: 0.0,
        }))?;
        Some(Rect {
            x: r.x.floor() - 1.0,
            y: r.y.floor() - 1.0,
            w: r.right().ceil() - r.x.floor() + 2.0,
            h: r.bottom().ceil() - r.y.floor() + 2.0,
        })
    }
    #[cfg(test)]
    mod tests {
        use super::*;
        fn near(a: f64, b: f64) {
            assert!((a - b).abs() < 1e-8, "{a} != {b}");
        }
        #[test]
        fn css_lengths_distinguish_em_units_from_exponents() {
            for (input, expected) in [
                ("12em", 12.0),
                (" -2.25px", -2.25),
                (".5rem", 0.5),
                ("1e2px", 100.0),
                ("3E-2px", 0.03),
                ("12%", 12.0),
            ] {
                assert_eq!(css_number(input), Some(expected));
            }
            for input in [
                "auto",
                "calc(2px + 1px)",
                "NaN",
                "infinity",
                "-.",
                "1e9999px",
                "",
            ] {
                assert_eq!(css_number(input), None);
            }
        }
        #[test]
        fn zoom_preserves_pointer_world_coordinate_and_limits() {
            let c = Camera {
                x: -419.0,
                y: 223.0,
                zoom: 0.35,
            };
            let p = Point { x: 900.0, y: 41.0 };
            for z in [0.00001, 0.25, 1.0, 4.2, 100.0] {
                let n = c.zoom_at(z, p);
                near(n.world(p).x, c.world(p).x);
                near(n.world(p).y, c.world(p).y);
                assert!((MIN_ZOOM..=MAX_ZOOM).contains(&n.zoom));
            }
            assert_eq!(c.zoom_at(f64::NAN, p), c);
        }
        #[test]
        fn board_names_hide_only_when_illegible_or_covering_a_neighbour() {
            use crate::canvas::label_is_cramped;
            let board = |x: f64, y: f64, w: f64, h: f64| Rect { x, y, w, h };
            // 6.4% zoom: a phone board is 25px wide, room for "0…" and nothing else.
            let phone = [board(0.0, 0.0, 25.0, 54.0)];
            assert!(label_is_cramped(0, 10, &phone));
            assert!(!label_is_cramped(0, 2, &phone), "a short name still fits");
            // Stacked boards: the lower name needs 20px of clear canvas above it.
            let tight = [board(0.0, 0.0, 90.0, 60.0), board(0.0, 70.0, 90.0, 60.0)];
            assert!(!label_is_cramped(0, 10, &tight));
            assert!(label_is_cramped(1, 10, &tight));
            let roomy = [board(0.0, 0.0, 90.0, 60.0), board(0.0, 80.0, 90.0, 60.0)];
            assert!(!label_is_cramped(1, 10, &roomy));
            // Neighbours side by side, and hidden boards, never matter.
            let side = [board(0.0, 0.0, 90.0, 60.0), board(90.0, 0.0, 90.0, 60.0)];
            assert!(!label_is_cramped(1, 10, &side));
            let hidden = [board(0.0, 60.0, 0.0, 0.0), board(0.0, 70.0, 90.0, 60.0)];
            assert!(!label_is_cramped(1, 10, &hidden));
        }
        #[test]
        fn fitting_handles_negative_world_positions_and_label_padding() {
            let bounds = Rect {
                x: -1900.0,
                y: -800.0,
                w: 3200.0,
                h: 2400.0,
            };
            let area = Rect {
                w: 900.0,
                h: 700.0,
                ..Rect::default()
            };
            let c = fit(bounds, area, 0.0);
            near(c.screen(bounds.center()).x, 450.0);
            near(c.screen(bounds.center()).y, 350.0);
            assert!(bounds.w * c.zoom <= 804.0);
            assert!(bounds.h * c.zoom <= 580.0);
            assert_eq!(
                fit(
                    Rect {
                        w: 10.0,
                        h: 10.0,
                        ..Rect::default()
                    },
                    area,
                    0.0
                )
                .zoom,
                1.0
            );
        }
        #[test]
        fn fitting_keeps_tall_artwork_above_the_dock() {
            let area = Rect {
                w: 332.0,
                h: 668.0,
                ..Rect::default()
            };
            let board = |w: f64, h: f64| Rect {
                w,
                h,
                ..Rect::default()
            };
            let tall = board(390.0, 3000.0);
            let c = fit(tall, area, 58.0);
            near(c.y, 48.0);
            near(c.y + tall.h * c.zoom, 668.0 - 58.0 - 36.0);
            // Artwork that never reaches the dock stays centred.
            let wide = board(1440.0, 900.0);
            assert_eq!(fit(wide, area, 58.0), fit(wide, area, 0.0));
        }
        #[test]
        fn resized_viewport_keeps_world_center() {
            let a = Rect {
                w: 800.0,
                h: 600.0,
                ..Rect::default()
            };
            let b = Rect {
                w: 1200.0,
                h: 500.0,
                ..a
            };
            let c = Camera::default();
            assert_eq!(c.world(a.center()), c.recenter(a, b).world(b.center()));
        }
        #[test]
        fn west_north_resize_keeps_opposite_corner_after_clamp_and_aspect() {
            let start = Rect {
                x: 20.0,
                y: 30.0,
                w: 160.0,
                h: 80.0,
            };
            let r = resize(start, Point { x: 800.0, y: 800.0 }, "nw", false, true);
            assert_eq!((r.w, r.h), (1.0, 1.0));
            near(r.right(), start.right());
            near(r.bottom(), start.bottom());
            let r = resize(start, Point { x: -80.0, y: -10.0 }, "nw", true, true);
            near(r.w / r.h, 2.0);
            near(r.right(), start.right());
            near(r.bottom(), start.bottom());
            let r = resize(start, Point { x: 20.0, y: 10.0 }, "nw", false, false);
            assert_eq!((r.x, r.y), (start.x, start.y));
        }
        #[test]
        fn drawing_in_all_directions_and_centered_square() {
            let p = Point { x: 20.0, y: 30.0 };
            let q = Point { x: -10.0, y: 40.0 };
            assert_eq!(
                draw_rect(p, q, false, false),
                Rect {
                    x: -10.0,
                    y: 30.0,
                    w: 30.0,
                    h: 10.0
                }
            );
            assert_eq!(
                draw_rect(p, q, true, true),
                Rect {
                    x: -10.0,
                    y: 0.0,
                    w: 60.0,
                    h: 60.0
                }
            );
        }
        #[test]
        fn flow_order_accounts_for_reverse_and_wrapped_rows() {
            let cells = [
                Rect {
                    x: 0.0,
                    y: 0.0,
                    w: 100.0,
                    h: 50.0,
                },
                Rect {
                    x: 120.0,
                    y: 0.0,
                    w: 100.0,
                    h: 50.0,
                },
                Rect {
                    x: 0.0,
                    y: 80.0,
                    w: 100.0,
                    h: 50.0,
                },
            ];
            assert_eq!(
                reorder(&cells, Point { x: 20.0, y: 110.0 }, false, false),
                Some((2, true))
            );
            assert_eq!(
                reorder(&cells, Point { x: 90.0, y: 25.0 }, false, true),
                Some((0, true))
            );
            assert_eq!(reorder(&[], Point::default(), true, false), None);
        }
        #[test]
        fn pen_curves_reflect_incoming_tangent_and_close() {
            let p = [
                PenPoint {
                    at: Point { x: 0.0, y: 0.0 },
                    out: Some(Point { x: 10.0, y: 0.0 }),
                },
                PenPoint {
                    at: Point { x: 30.0, y: 20.0 },
                    out: Some(Point { x: 40.0, y: 30.0 }),
                },
                PenPoint {
                    at: Point { x: 0.0, y: 40.0 },
                    out: None,
                },
            ];
            assert_eq!(
                pen_path(&p, true),
                "M0 0 C10 0 20 10 30 20 C40 30 0 40 0 40 C0 40 -10 0 0 0 Z"
            );
            assert_eq!(
                pen_bounds(&p),
                Some(Rect {
                    x: -11.0,
                    y: -1.0,
                    w: 52.0,
                    h: 42.0
                })
            );
            assert_eq!(pen_path(&[], true), "");
            assert_eq!(pen_bounds(&[]), None);
        }
        #[test]
        fn marquee_overlap_and_union_do_not_require_containment() {
            let a = Rect {
                x: -10.0,
                y: 0.0,
                w: 20.0,
                h: 20.0,
            };
            let b = Rect {
                x: 5.0,
                y: 5.0,
                w: 20.0,
                h: 20.0,
            };
            assert!(a.intersects(b));
            assert!(!a.intersects(Rect { x: 10.0, ..b }));
            assert_eq!(
                union([a, b]),
                Some(Rect {
                    x: -10.0,
                    y: 0.0,
                    w: 35.0,
                    h: 25.0
                })
            );
        }
    }
}

use crate::{api, dom, state};
use geometry::{Camera, PenPoint, Point, Rect};
use serde_json::{json, Map, Value};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet, VecDeque},
};
use wasm_bindgen::{closure::Closure, JsCast, JsValue};
use wasm_bindgen_futures::{future_to_promise, JsFuture};
use web_sys::{
    CssStyleDeclaration, Element, Event, EventTarget, HtmlElement, KeyboardEvent, PointerEvent,
    WheelEvent,
};

const BASE_CSS: &str = ".sheet-root,.sheet-root *{box-sizing:border-box}.sheet-root{font-family:system-ui,sans-serif;font-size:12px;line-height:16px;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;font-synthesis:none;overflow-wrap:anywhere;text-underline-position:from-font}.sheet-root svg{display:block}.sheet-root [data-hidden]{display:none!important}.board-content [contenteditable=plaintext-only]{user-select:text;-webkit-user-select:text}.board-content a{cursor:inherit}";
const SVG_NS: &str = "http://www.w3.org/2000/svg";
const LAYER_LIMIT: usize = 6;

#[derive(Clone, Default)]
struct View {
    camera: Camera,
    fitted: bool,
    fit_ids: Option<Vec<String>>,
    viewport: Rect,
}
#[derive(Clone)]
struct Board {
    el: Element,
    content: Element,
    label: Element,
    key: String,
    unlabeled: bool,
    name_chars: usize,
}
#[derive(Clone)]
struct Layer {
    el: Element,
    labels: Element,
    boards: HashMap<String, Board>,
    file_id: String,
}
#[derive(Clone)]
struct StyleBackup {
    el: Element,
    css: Option<String>,
}
impl StyleBackup {
    fn new(el: &Element) -> Self {
        Self {
            el: el.clone(),
            css: el.get_attribute("style"),
        }
    }
    fn restore(&self) {
        match &self.css {
            Some(s) => {
                let _ = self.el.set_attribute("style", s);
            }
            None => {
                let _ = self.el.remove_attribute("style");
            }
        }
    }
}
#[derive(Clone)]
struct MoveItem {
    id: String,
    el: Element,
    left: f64,
    top: f64,
    backup: StyleBackup,
}
#[derive(Clone)]
struct Flow {
    id: String,
    parent: Element,
    siblings: Vec<String>,
}
#[derive(Clone)]
struct DropTarget {
    sibling: String,
    before: bool,
}
#[derive(Clone)]
struct DrawTarget {
    id: String,
    origin: Point,
}
#[derive(Clone)]
enum GestureKind {
    Pan {
        start: Point,
        camera: Camera,
    },
    Pinch {
        ids: (i32, i32),
        start: Point,
        distance: f64,
        camera: Camera,
    },
    Marquee {
        start: Point,
        base: Vec<String>,
        targets: Vec<(String, Rect)>,
    },
    Move {
        start: Point,
        zoom: f64,
        items: Vec<MoveItem>,
        flow: Option<Flow>,
        drop: Option<DropTarget>,
        moved: bool,
    },
    Resize {
        start: Point,
        zoom: f64,
        id: String,
        el: Element,
        outer: Element,
        initial: Rect,
        handle: String,
        movable: bool,
        next: Map<String, Value>,
        backups: Vec<StyleBackup>,
        fixed_flex: bool,
    },
    Draw {
        start: Point,
        rect: Rect,
        tool: String,
        target: Option<DrawTarget>,
        ghost: Element,
        dragged: bool,
        ordinal: usize,
    },
    Pen {
        index: usize,
    },
}
#[derive(Clone)]
struct Gesture {
    pointer: i32,
    file_id: String,
    page_id: String,
    key: String,
    kind: GestureKind,
}
#[derive(Clone)]
struct Pen {
    key: String,
    file_id: String,
    target: DrawTarget,
    points: Vec<PenPoint>,
    svg: Element,
}
#[derive(Clone)]
struct Editing {
    id: String,
    file_id: String,
    key: String,
    el: Element,
    original: String,
    backup: StyleBackup,
}
#[derive(Default)]
struct Canvas {
    initialized: bool,
    key: String,
    layers: HashMap<String, Layer>,
    order: VecDeque<String>,
    views: HashMap<String, View>,
    gesture: Option<Gesture>,
    pen: Option<Pen>,
    editing: Option<Editing>,
    saving_edit: Option<js_sys::Promise>,
    saving_pen: Option<js_sys::Promise>,
    hover: Option<String>,
    space: bool,
    touches: HashMap<i32, Point>,
    token_styles: HashMap<String, Element>,
    font_styles: HashMap<String, Element>,
    loaded_families: HashSet<String>,
    metrics: HashMap<String, f64>,
    frame_pending: bool,
    drawn_zoom: f64,
    observer: Option<JsValue>,
    observer_callback: Option<Closure<dyn FnMut()>>,
}
thread_local! { static CANVAS: RefCell<Canvas> = RefCell::new(Canvas::default()); }

fn string<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}
fn style_value<'a>(node: &'a Value, key: &str) -> &'a str {
    node.get("styles").map(|s| string(s, key)).unwrap_or("")
}
fn children(node: &Value) -> &[Value] {
    node.get("children")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}
fn number(text: &str) -> Option<f64> {
    geometry::css_number(text)
}
fn numeric(value: &Value) -> f64 {
    value
        .as_f64()
        .filter(|n| n.is_finite())
        .or_else(|| value.as_str().and_then(number))
        .unwrap_or(0.0)
}
fn px(n: f64) -> String {
    format!("{}px", if n.is_finite() { n } else { 0.0 })
}
fn fmt(n: f64) -> String {
    let n = (n * 10.0).round() / 10.0;
    if n == 0.0 {
        "0".into()
    } else {
        n.to_string()
    }
}
fn css(el: &Element) -> Option<CssStyleDeclaration> {
    // SVGElement.style is a native CSSStyleDeclaration too; no SVG web-sys
    // feature or executable script is needed to use it.
    el.dyn_ref::<HtmlElement>()
        .map(HtmlElement::style)
        .or_else(|| {
            js_sys::Reflect::get(el.as_ref(), &"style".into())
                .ok()?
                .dyn_into()
                .ok()
        })
}
fn set_css(el: &Element, key: &str, value: &str) {
    if let Some(s) = css(el) {
        let _ = s.set_property(key, value);
    }
}
fn computed(el: &Element) -> Option<CssStyleDeclaration> {
    dom::window().get_computed_style(el).ok().flatten()
}
fn property(style: &Option<CssStyleDeclaration>, key: &str) -> String {
    style
        .as_ref()
        .and_then(|s| s.get_property_value(key).ok())
        .unwrap_or_default()
}
fn toggle(el: &Element, class: &str, on: bool) {
    let _ = el.class_list().toggle_with_force(class, on);
}
fn element(tag: &str, class: &str) -> Option<Element> {
    let el = dom::document().create_element(tag).ok()?;
    if !class.is_empty() {
        el.set_class_name(class);
    }
    Some(el)
}
fn append(parent: &Element, child: &Element) {
    let _ = parent.append_child(child);
}
fn query_in(parent: &Element, selector: &str) -> Option<Element> {
    parent.query_selector(selector).ok().flatten()
}
fn all_in(parent: &Element, selector: &str) -> Vec<Element> {
    let Ok(nodes) = parent.query_selector_all(selector) else {
        return vec![];
    };
    (0..nodes.length())
        .filter_map(|i| nodes.get(i)?.dyn_into().ok())
        .collect()
}
fn css_string(value: &str) -> String {
    value
        .chars()
        .map(|c| match c {
            '"' => "\\\"".into(),
            '\\' => "\\\\".into(),
            '<' => "\\3c ".into(),
            c if c.is_control() => format!("\\{:x} ", c as u32),
            c => c.to_string(),
        })
        .collect()
}
fn id_selector(attr: &str, id: &str) -> String {
    format!("[{attr}=\"{}\"]", css_string(id))
}
fn context() -> (String, String, String) {
    state::read(|s| {
        let f = string(&s.file, "id").to_string();
        let p = string(&s.file, "activePageId").to_string();
        let k = json!([f, p]).to_string();
        (f, p, k)
    })
}
fn view() -> View {
    let (_, _, key) = context();
    CANVAS.with(|c| c.borrow_mut().views.entry(key).or_default().clone())
}
fn update_view(f: impl FnOnce(&mut View)) {
    let (_, _, key) = context();
    CANVAS.with(|c| f(c.borrow_mut().views.entry(key).or_default()));
}
fn area() -> Rect {
    dom::el("canvas")
        .map(|c| {
            let r = c.get_bounding_client_rect();
            Rect {
                w: r.width(),
                h: r.height(),
                ..Rect::default()
            }
        })
        .unwrap_or_default()
}
/// How much of the canvas, from its bottom edge, the tool dock covers.
fn dock_height() -> f64 {
    let hidden = dom::el("app").is_some_and(|app| app.class_list().contains("ui-hidden"));
    match (dom::el("canvas"), dom::el("rail")) {
        (Some(canvas), Some(rail)) if !hidden => {
            let (canvas, rail) = (canvas.get_bounding_client_rect(), rail.get_bounding_client_rect());
            (canvas.bottom() - rail.top()).clamp(0.0, canvas.height().max(0.0))
        }
        _ => 0.0,
    }
}
fn screen_point(x: f64, y: f64) -> Point {
    let r = dom::el("canvas").map(|c| c.get_bounding_client_rect());
    Point {
        x: x - r.as_ref().map(|r| r.left()).unwrap_or(0.0),
        y: y - r.as_ref().map(|r| r.top()).unwrap_or(0.0),
    }
}
fn client_point(e: &PointerEvent) -> Point {
    Point {
        x: e.client_x() as f64,
        y: e.client_y() as f64,
    }
}
fn event_point(e: &PointerEvent) -> Point {
    screen_point(e.client_x() as f64, e.client_y() as f64)
}
fn world_point(e: &PointerEvent) -> Point {
    view().camera.world(event_point(e))
}
fn screen_rect(el: &Element) -> Rect {
    let r = el.get_bounding_client_rect();
    let p = screen_point(r.left(), r.top());
    Rect {
        x: p.x,
        y: p.y,
        w: r.width(),
        h: r.height(),
    }
}
fn rect_style(el: &Element, r: Rect) {
    for (k, v) in [
        ("left", r.x),
        ("top", r.y),
        ("width", r.w.max(0.0)),
        ("height", r.h.max(0.0)),
    ] {
        set_css(el, k, &px(v));
    }
}
fn active_boards() -> Vec<(String, Board)> {
    CANVAS.with(|c| {
        let c = c.borrow();
        c.layers
            .get(&c.key)
            .map(|l| {
                l.boards
                    .iter()
                    .map(|(id, b)| (id.clone(), b.clone()))
                    .collect()
            })
            .unwrap_or_default()
    })
}
fn current_selection() -> Vec<String> {
    state::read(|s| s.selection.clone())
}
fn select_if_changed(ids: Vec<String>) {
    if current_selection() != ids {
        crate::select(ids);
    }
}
fn focus(el: &Element) {
    if let Some(el) = el.dyn_ref::<HtmlElement>() {
        let _ = el.focus();
    }
}
fn typing(event: &Event) -> bool {
    dom::closest(
        event,
        "input,textarea,select,[contenteditable='true'],[contenteditable='plaintext-only']",
    )
    .is_some()
}
fn schedule(f: impl FnOnce() + 'static) {
    let callback = Closure::once_into_js(move || f());
    if dom::window()
        .request_animation_frame(callback.unchecked_ref())
        .is_err()
    { /* A closed WebView cannot paint. */ }
}

/// Return the DOM node in the currently visible page (including SVG descendants).
pub fn element_for(id: &str) -> Option<Element> {
    let host = CANVAS.with(|c| {
        let c = c.borrow();
        c.layers.get(&c.key).map(|l| l.el.clone())
    })?;
    query_in(&host, &id_selector("data-id", id))
}
pub fn zoom() -> f64 {
    view().camera.zoom
}
pub fn is_editing() -> bool {
    CANVAS.with(|c| c.borrow().editing.is_some())
}
pub fn set_zoom(value: f64) {
    zoom_at(value, area().center());
}
fn zoom_at(value: f64, anchor: Point) {
    update_view(|v| {
        v.camera = v.camera.zoom_at(value, anchor);
        v.fitted = true;
        v.fit_ids = None;
        v.viewport = area();
    });
    apply_view();
    // Overlays follow every step; text settles once zooming stops.
    draw_overlay();
    render_pins();
    settle_after_zoom();
}
pub fn zoom_to_fit(ids: Option<Vec<String>>) {
    let ids = ids.unwrap_or_default();
    let targets = if ids.is_empty() {
        children(&state::page())
            .iter()
            .map(|n| string(n, "id").to_string())
            .collect()
    } else {
        ids.clone()
    };
    let camera = view().camera;
    let bounds = geometry::union(targets.iter().filter_map(|id| {
        let el = element_for(id)?;
        if !visible(&el) {
            return None;
        }
        let r = screen_rect(&el);
        let p = camera.world(Point { x: r.x, y: r.y });
        Some(Rect {
            x: p.x,
            y: p.y,
            w: r.w / camera.zoom,
            h: r.h / camera.zoom,
        })
    }));
    let a = area();
    if a.w <= 0.0 || a.h <= 0.0 {
        return;
    }
    if let Some(bounds) = bounds {
        update_view(|v| {
            v.camera = geometry::fit(bounds, a, dock_height());
            v.fitted = true;
            v.fit_ids = Some(ids);
            v.viewport = a;
        });
        apply_view();
        schedule_settle();
    }
}
fn resize_viewport() {
    let a = area();
    let v = view();
    if a.w <= 0.0 || a.h <= 0.0 || (a.w == v.viewport.w && a.h == v.viewport.h) {
        return;
    }
    if v.fitted {
        if let Some(ids) = v.fit_ids {
            zoom_to_fit(Some(ids));
            return;
        }
    }
    update_view(|v| {
        if v.viewport.w > 0.0 && v.viewport.h > 0.0 {
            v.camera = v.camera.recenter(v.viewport, a);
        }
        v.viewport = a;
    });
    apply_view();
}
thread_local! {
    // Bumped by every zoom step, so only the last step's delayed work runs.
    static ZOOM_STEP: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}
/// #world is one compositor layer, so pan and zoom move pixels instead of repainting. Chromium
/// (WebView2 on Windows) keeps that layer at the scale it was drawn; WebKit on macOS redraws it
/// sharp by itself. So in Chromium only, once zooming has stopped, drop the layer for a frame to
/// redraw the artwork at the new zoom. Doing it on every zoom step repaints the whole design many
/// times a second: boards flash blank and the panels over the canvas flicker.
fn sharpen_after_zoom(zoom_now: f64) {
    let chromium = dom::window()
        .navigator()
        .user_agent()
        .is_ok_and(|ua| ua.contains("Chrome/"));
    if !chromium {
        return;
    }
    let first = CANVAS.with(|c| {
        let mut c = c.borrow_mut();
        let first = c.drawn_zoom == 0.0;
        if first {
            c.drawn_zoom = zoom_now;
        }
        first
    });
    if first || CANVAS.with(|c| c.borrow().drawn_zoom == zoom_now) {
        return;
    }
    let step = ZOOM_STEP.with(|s| {
        s.set(s.get() + 1);
        s.get()
    });
    dom::later(250, move || {
        if ZOOM_STEP.with(|s| s.get()) != step {
            return;
        }
        if CANVAS.with(|c| c.borrow().gesture.is_some()) {
            return sharpen_after_zoom(zoom());
        }
        let Some(world) = dom::el("world") else {
            return;
        };
        CANVAS.with(|c| c.borrow_mut().drawn_zoom = zoom());
        set_css(&world, "will-change", "auto");
        schedule(|| {
            schedule(|| {
                if let Some(world) = dom::el("world") {
                    set_css(&world, "will-change", "transform");
                }
            })
        });
    });
}
thread_local! {
    static SETTLE_STEP: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}
/// Text is measured and settled once zooming stops, not on every zoom step: settling writes and
/// measures every text layer, which repaints the whole design.
fn settle_after_zoom() {
    let step = SETTLE_STEP.with(|s| {
        s.set(s.get() + 1);
        s.get()
    });
    dom::later(150, move || {
        if SETTLE_STEP.with(|s| s.get()) != step {
            return;
        }
        if CANVAS.with(|c| c.borrow().gesture.is_some()) {
            return settle_after_zoom();
        }
        schedule_settle();
    });
}
fn apply_view() {
    let v = view();
    if let Some(el) = dom::el("world") {
        set_css(
            &el,
            "transform",
            &format!(
                "translate({}px,{}px) scale({})",
                v.camera.x, v.camera.y, v.camera.zoom
            ),
        );
        sharpen_after_zoom(v.camera.zoom);
    }
    if let Some(el) = dom::el("labels") {
        set_css(
            &el,
            "transform",
            &format!("translate({}px,{}px)", v.camera.x, v.camera.y),
        );
    }
    let percentage = if v.camera.zoom < 0.1 {
        fmt(v.camera.zoom * 100.0)
    } else {
        format!("{:.0}", v.camera.zoom * 100.0)
    };
    dom::text("zoom-button", &format!("{percentage}%"));
    sync_labels();
    draw_overlay();
    render_pins();
    draw_pen();
}
/// Screen space a board name takes above its board: one 14px line and its gap.
const LABEL_HEIGHT: f64 = 20.0;
/// Whether a board name should step aside: either the board is too narrow on screen for the name to
/// say anything ("0…"), or the name would cover another board.
fn label_is_cramped(index: usize, name_chars: usize, boards: &[Rect]) -> bool {
    let board = boards[index];
    let text = name_chars as f64 * 6.5;
    if board.w < text.min(44.0) {
        return true;
    }
    let (right, top) = (board.x + board.w.min(text), board.y - LABEL_HEIGHT);
    boards.iter().enumerate().any(|(i, other)| {
        i != index
            && other.w > 0.0
            && other.x < right
            && other.x + other.w > board.x
            && other.y < board.y
            && other.y + other.h > top
    })
}
fn sync_labels() {
    let z = zoom();
    // Measure everything before writing anything, so a frame costs one layout however many boards.
    let boards: Vec<_> = active_boards().into_iter().map(|(_, b)| b).collect();
    let rects: Vec<Rect> = boards
        .iter()
        .map(|b| {
            let s = css(&b.el);
            let size = b
                .content
                .first_element_child()
                .map(|e| e.get_bounding_client_rect());
            Rect {
                x: number(&property(&s, "left")).unwrap_or(0.0) * z,
                y: number(&property(&s, "top")).unwrap_or(0.0) * z,
                w: size.as_ref().map_or(0.0, |r| r.width().max(0.0)),
                h: size.as_ref().map_or(0.0, |r| r.height().max(0.0)),
            }
        })
        .collect();
    for (i, b) in boards.iter().enumerate() {
        let r = rects[i];
        set_css(
            &b.label,
            "transform",
            &format!("translate({}px,{}px) translateY(-100%)", r.x, r.y),
        );
        set_css(&b.label, "max-width", &px(r.w));
        toggle(&b.label, "cramped", label_is_cramped(i, b.name_chars, &rects));
        // An empty value leaves visibility to the stylesheet's `cramped` rule.
        set_css(
            &b.label,
            "visibility",
            if b.unlabeled || r.w <= 0.0 {
                "hidden"
            } else {
                ""
            },
        );
    }
}

fn visible(el: &Element) -> bool {
    if el.has_attribute("data-hidden") {
        return false;
    }
    let s = computed(el);
    property(&s, "display") != "none" && property(&s, "visibility") != "hidden"
}
fn style_element(id: &str) -> Option<Element> {
    if let Some(el) = dom::el(id) {
        return Some(el);
    }
    let el = element("style", "")?;
    el.set_id(id);
    let head = dom::query("head")?;
    append(&head, &el);
    Some(el)
}
fn replace_text(el: &Element, text: &str) {
    if el.text_content().as_deref() != Some(text) {
        el.set_text_content(Some(text));
    }
}
fn ensure_fonts(file: &Value, page: &Value) {
    fn families(node: &Value, out: &mut HashSet<String>) {
        for f in style_value(node, "fontFamily").split(',') {
            let f = f.trim().trim_matches(['\'', '"']);
            if !f.is_empty() && !f.contains('(') && !f.contains(')') {
                out.insert(f.to_string());
            }
        }
        for child in children(node) {
            families(child, out);
        }
    }
    let mut wanted = HashSet::new();
    families(page, &mut wanted);
    for token in file
        .get("tokens")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if string(token, "name").to_ascii_lowercase().contains("font") {
            for family in string(token, "value").split(',') {
                let family = family.trim().trim_matches(['\'', '"']);
                if !family.is_empty()
                    && !family
                        .chars()
                        .any(|c| matches!(c, '(' | ')' | ';' | ':' | '{'))
                {
                    wanted.insert(family.to_string());
                }
            }
        }
    }
    let own: HashSet<String> = file
        .get("fonts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|f| string(f, "family").to_lowercase())
        .collect();
    for family in wanted {
        let lower = family.to_lowercase();
        if own.contains(&lower)
            || matches!(
                lower.as_str(),
                "inter"
                    | "serif"
                    | "sans-serif"
                    | "monospace"
                    | "cursive"
                    | "fantasy"
                    | "system-ui"
                    | "ui-sans-serif"
                    | "ui-serif"
                    | "ui-monospace"
                    | "ui-rounded"
                    | "emoji"
                    | "math"
                    | "fangsong"
                    | "inherit"
                    | "initial"
                    | "unset"
            )
        {
            continue;
        }
        if !CANVAS.with(|c| c.borrow_mut().loaded_families.insert(lower)) {
            continue;
        }
        let Some(link) = element("link", "") else {
            continue;
        };
        let _ = link.set_attribute("rel", "stylesheet");
        let url = format!(
            "/api/fonts.css?family={}",
            js_sys::encode_uri_component(&family)
                .as_string()
                .unwrap_or_default()
        );
        let _ = link.set_attribute("href", &url);
        if let Some(head) = dom::query("head") {
            append(&head, &link);
        }
    }
}
fn update_file_styles(file: &Value, open_tabs: &[String]) {
    let id = string(file, "id");
    let selector = format!("[data-tokens=\"{}\"]", css_string(id));
    let tokens = sheet_core::render::token_css(file).replacen(":root", &selector, 1);
    let fonts = sheet_core::render::font_face_css(file);
    CANVAS.with(|c| {
        let mut c = c.borrow_mut();
        let obsolete: Vec<String> = c
            .token_styles
            .keys()
            .filter(|key| key.as_str() != id && !open_tabs.contains(key))
            .cloned()
            .collect();
        for key in obsolete {
            if let Some(el) = c.token_styles.remove(&key) {
                el.remove();
            }
            if let Some(el) = c.font_styles.remove(&key) {
                el.remove();
            }
        }
        if !c.token_styles.contains_key(id) {
            if let Some(el) = element("style", "") {
                if let Some(head) = dom::query("head") {
                    append(&head, &el);
                }
                c.token_styles.insert(id.to_string(), el);
            }
        }
        if !c.font_styles.contains_key(id) {
            if let Some(el) = element("style", "") {
                if let Some(head) = dom::query("head") {
                    append(&head, &el);
                }
                c.font_styles.insert(id.to_string(), el);
            }
        }
        if let Some(el) = c.token_styles.get(id) {
            replace_text(el, &tokens);
        }
        if let Some(el) = c.font_styles.get(id) {
            replace_text(el, &fonts);
        }
    });
    for panel in ["left", "right"] {
        if let Some(el) = dom::el(panel) {
            let _ = el.set_attribute("data-tokens", id);
        }
    }
}

/// Reconcile only changed boards. A live text edit or pointer preview keeps its
/// DOM until it has committed, so remote snapshots cannot erase local typing.
pub fn render(reason: &str) {
    let (file_id, _, key) = context();
    if file_id.is_empty() {
        return;
    }
    let switched = CANVAS.with(|c| c.borrow().key != key);
    if switched {
        cancel_gesture();
        if is_editing() {
            crate::run(async { finish_editing().await });
        }
        if CANVAS.with(|c| c.borrow().pen.is_some()) {
            crate::run(async { finish_pen(false).await });
        }
        CANVAS.with(|c| {
            let mut c = c.borrow_mut();
            c.hover = None;
            c.key = key.clone();
        });
    } else if matches!(reason, "selection" | "tool" | "hover") {
        draw_overlay();
        render_pins();
        return;
    }
    let (file, open_tabs) = state::read(|s| (s.file.clone(), s.open_tabs.clone()));
    let page = state::page();
    if let Some(canvas) = dom::el("canvas") {
        let background = string(&page, "background");
        set_css(
            &canvas,
            "background",
            if background.is_empty() {
                "#1e1e1e"
            } else {
                background
            },
        );
        sync_tool_class(&canvas);
    }
    update_file_styles(&file, &open_tabs);
    ensure_fonts(&file, &page);
    if CANVAS.with(|c| c.borrow().gesture.is_some()) {
        apply_view();
        return;
    }
    let existing = CANVAS.with(|c| c.borrow_mut().layers.remove(&key));
    let mut layer = if let Some(layer) = existing {
        layer
    } else {
        let (Some(host), Some(labels), Some(world), Some(label_host)) = (
            element("div", "world-layer"),
            element("div", "label-layer"),
            dom::el("world"),
            dom::el("labels"),
        ) else {
            return;
        };
        let _ = host.set_attribute("data-tokens", &file_id);
        append(&world, &host);
        append(&label_host, &labels);
        Layer {
            el: host,
            labels,
            boards: HashMap::new(),
            file_id: file_id.clone(),
        }
    };
    let editing = CANVAS.with(|c| c.borrow().editing.clone());
    let mut seen = HashSet::new();
    let mut changed = HashSet::new();
    for (index, node) in children(&page).iter().enumerate() {
        let id = string(node, "id");
        if id.is_empty() {
            continue;
        }
        seen.insert(id.to_string());
        if !layer.boards.contains_key(id) {
            let (Some(el), Some(content), Some(label), Some(name)) = (
                element("div", "board"),
                element("div", "board-content sheet-root"),
                element("div", "board-label"),
                element("span", "label-text"),
            ) else {
                continue;
            };
            let _ = el.set_attribute("data-board", id);
            let _ = label.set_attribute("data-board-label", id);
            append(&el, &content);
            append(&label, &name);
            append(&layer.el, &el);
            append(&layer.labels, &label);
            layer.boards.insert(
                id.to_string(),
                Board {
                    el,
                    content,
                    label,
                    key: String::new(),
                    unlabeled: false,
                    name_chars: 0,
                },
            );
        }
        let b = layer.boards.get_mut(id).unwrap();
        for key in ["left", "top"] {
            let value = &node["styles"][key];
            let val = if value.is_number() {
                px(numeric(value))
            } else {
                value.as_str().unwrap_or("0px").to_string()
            };
            set_css(&b.el, key, &val);
        }
        b.unlabeled = string(node, "type") != "artboard"
            || node["hidden"].as_bool().unwrap_or(false)
            || matches!(style_value(node, "visibility"), "hidden" | "collapse")
            || style_value(node, "display") == "none";
        b.name_chars = string(node, "name").chars().count();
        if let Some(name) = query_in(&b.label, ".label-text") {
            replace_text(&name, string(node, "name"));
        }
        let working = file
            .get("working")
            .and_then(Value::as_array)
            .map(|v| v.iter().any(|v| v.as_str() == Some(id)))
            .unwrap_or(false);
        toggle(&b.el, "working", working);
        if working {
            if query_in(&b.label, ".agent-chip").is_none() {
                if let Some(chip) = element("span", "agent-chip") {
                    chip.set_text_content(Some("Agent working"));
                    append(&b.label, &chip);
                }
            }
        } else if let Some(chip) = query_in(&b.label, ".agent-chip") {
            chip.remove();
        }
        let serialized = node.to_string();
        if b.key != serialized
            && !editing
                .as_ref()
                .map(|e| b.content.contains(Some(&e.el)))
                .unwrap_or(false)
        {
            let before: HashSet<String> = if working {
                all_in(&b.content, "[data-id]")
                    .iter()
                    .filter_map(|e| e.get_attribute("data-id"))
                    .collect()
            } else {
                HashSet::new()
            };
            let mut root = node.clone();
            // The board wrapper owns world placement for every page child,
            // including loose SVG/text imported at page level.
            if let Some(styles) = root.get_mut("styles").and_then(Value::as_object_mut) {
                styles.remove("left");
                styles.remove("top");
                styles.remove("right");
                styles.remove("bottom");
                styles.insert("position".into(), json!("relative"));
            }
            b.content
                .set_inner_html(&sheet_core::render::render_node(&root, true));
            b.key = serialized;
            changed.insert(id.to_string());
            if let Some(root) = b.content.first_element_child() {
                set_css(
                    &b.content,
                    "border-radius",
                    &property(&computed(&root), "border-radius"),
                );
            }
            if working && !before.is_empty() {
                for el in all_in(&b.content, "[data-id]") {
                    if !el
                        .get_attribute("data-id")
                        .map(|id| before.contains(&id))
                        .unwrap_or(true)
                    {
                        let parent = el
                            .parent_element()
                            .and_then(|p| p.closest("[data-id]").ok().flatten())
                            .and_then(|p| p.get_attribute("data-id"));
                        if parent.map(|p| before.contains(&p)).unwrap_or(false) {
                            toggle(&el, "canvas-arrived", true);
                        }
                    }
                }
            }
        }
        let at = layer.el.children().item(index as u32);
        if at.as_ref() != Some(&b.el) {
            let _ = layer
                .el
                .insert_before(&b.el, at.as_ref().map(|e| e.as_ref()));
        }
    }
    let removed: Vec<String> = layer
        .boards
        .keys()
        .filter(|id| !seen.contains(*id))
        .cloned()
        .collect();
    for id in removed {
        if let Some(b) = layer.boards.remove(&id) {
            b.el.remove();
            b.label.remove();
        }
    }
    CANVAS.with(|c| {
        let mut c = c.borrow_mut();
        c.layers.insert(key.clone(), layer);
        c.order.retain(|k| k != &key);
        c.order.push_back(key.clone());
        let candidates: Vec<String> = c.order.iter().cloned().collect();
        for candidate in candidates {
            let protected = c
                .editing
                .as_ref()
                .map(|e| e.key == candidate)
                .unwrap_or(false)
                || c.pen.as_ref().map(|p| p.key == candidate).unwrap_or(false);
            if candidate != key
                && !protected
                && c.layers
                    .get(&candidate)
                    .map(|l| c.layers.len() > LAYER_LIMIT || !open_tabs.contains(&l.file_id))
                    .unwrap_or(false)
            {
                if let Some(l) = c.layers.remove(&candidate) {
                    l.el.remove();
                    l.labels.remove();
                }
                c.order.retain(|k| k != &candidate);
            }
        }
        for (k, l) in &c.layers {
            toggle(&l.el, "away", k != &key);
            toggle(&l.labels, "away", k != &key);
        }
    });
    dom::set_hidden("empty", !children(&page).is_empty());
    apply_view();
    if switched {
        settle_text(None);
    } else if !changed.is_empty() {
        settle_text(Some(&changed));
    }
    if !view().fitted && !children(&page).is_empty() {
        zoom_to_fit(None);
    } else {
        resize_viewport();
        draw_overlay();
        render_pins();
    }
}

fn is_hug_text(node: &Value, parent: Option<&Value>) -> bool {
    if string(node, "type") != "text" {
        return false;
    }
    let s = &node["styles"];
    if string(s, "width") == "max-content" {
        return true;
    }
    if !string(s, "width").is_empty()
        || !string(s, "flex").is_empty()
        || (!string(s, "flexGrow").is_empty() && string(s, "flexGrow") != "0")
    {
        return false;
    }
    if string(s, "position") == "absolute" || string(s, "display") == "inline-block" {
        return true;
    }
    let Some(p) = parent else {
        return false;
    };
    if !style_value(p, "display").contains("flex") {
        return false;
    }
    if !style_value(p, "flexDirection").contains("column") {
        return true;
    }
    let align = if style_value(node, "alignSelf").is_empty() {
        style_value(p, "alignItems")
    } else {
        style_value(node, "alignSelf")
    };
    !matches!(align, "stretch" | "normal" | "")
}
fn schedule_settle() {
    let queued = CANVAS.with(|c| {
        let mut c = c.borrow_mut();
        if c.frame_pending {
            return true;
        }
        c.frame_pending = true;
        false
    });
    if queued {
        return;
    }
    schedule(|| {
        CANVAS.with(|c| c.borrow_mut().frame_pending = false);
        if !CANVAS.with(|c| c.borrow().gesture.is_some()) {
            settle_text(None);
            draw_overlay();
            render_pins();
        }
    });
}
fn transformed(el: &Element, stop: &Element) -> bool {
    let mut current = Some(el.clone());
    while let Some(el) = current {
        if el == *stop {
            return false;
        }
        let s = computed(&el);
        if ["rotate", "transform"].iter().any(|key| {
            let p = property(&s, key);
            !p.is_empty() && p != "none"
        }) {
            return true;
        }
        current = el.parent_element();
    }
    false
}
/// Match the shared renderer's whole-pixel hug widths and fractional baseline
/// settling, using DOM probes (never a bitmap canvas or injected JavaScript).
/// Settles text in `only` these boards (those just rebuilt), or in every board when None.
/// Measuring forces layout, so an edit to one board must not measure the whole page.
fn settle_text(only: Option<&HashSet<String>>) {
    if is_editing() {
        return;
    }
    let mut texts = Vec::new();
    let mut hugs = Vec::new();
    fn collect<'a>(
        node: &'a Value,
        parent: Option<&'a Value>,
        out: &mut Vec<(&'a Value, Option<&'a Value>)>,
    ) {
        if string(node, "type") == "text" {
            out.push((node, parent));
        }
        for child in children(node) {
            collect(child, Some(node), out);
        }
    }
    let page = state::page();
    for (id, b) in active_boards() {
        if only.is_some_and(|only| !only.contains(&id)) {
            continue;
        }
        let Some(root) = b.content.first_element_child() else {
            continue;
        };
        let Some(board) = children(&page).iter().find(|n| string(n, "id") == id) else {
            continue;
        };
        let elements: HashMap<String, Element> = all_in(&b.content, "[data-text]")
            .into_iter()
            .filter_map(|el| Some((el.get_attribute("data-id")?, el)))
            .collect();
        let mut nodes = Vec::new();
        collect(board, None, &mut nodes);
        for (node, parent) in nodes {
            let Some(el) = elements.get(string(node, "id")) else {
                continue;
            };
            if is_hug_text(node, parent) {
                set_css(el, "width", style_value(node, "width"));
                hugs.push(el.clone());
            }
            set_css(el, "translate", style_value(node, "translate"));
            texts.push((el.clone(), root.clone(), b.content.clone()));
        }
    }
    let widths: Vec<f64> = hugs
        .iter()
        .map(|e| number(&property(&computed(e), "width")).unwrap_or(0.0))
        .collect();
    for (el, w) in hugs.iter().zip(widths) {
        if w > 0.0 {
            set_css(el, "width", &px((w - 0.01).ceil()));
        }
    }
    if zoom() < 0.25 {
        return;
    }
    let mut wanted: HashMap<String, (String, bool)> = HashMap::new();
    let mut records = Vec::new();
    for (el, root, stop) in texts {
        let cs = computed(&el);
        let line = number(&property(&cs, "line-height")).unwrap_or(0.0);
        let size = number(&property(&cs, "font-size")).unwrap_or(0.0);
        if line <= 0.0 || size <= 0.0 || transformed(&el, &stop) {
            continue;
        }
        let fs = property(&cs, "font-style");
        let fw = property(&cs, "font-weight");
        let stretch = property(&cs, "font-stretch");
        let family = property(&cs, "font-family");
        let sk = format!("s:{fs} {fw} {stretch} {family}");
        let ok = format!("o:{fs} {fw} {stretch} {size}/{line} {family}");
        for (key, font, skew) in [
            (
                sk.clone(),
                format!("font:{fs} {fw} 1000px/1000px {family};font-stretch:{stretch}"),
                true,
            ),
            (
                ok.clone(),
                format!("font:{fs} {fw} {size}px/{line}px {family};font-stretch:{stretch}"),
                false,
            ),
        ] {
            if !CANVAS.with(|c| c.borrow().metrics.contains_key(&key)) {
                wanted.insert(key, (font, skew));
            }
        }
        records.push((el, root, cs, line, size, sk, ok));
    }
    if !wanted.is_empty() {
        if let (Some(box_el), Some(body)) = (element("div", ""), dom::document().body()) {
            let _ = box_el.set_attribute(
                "style",
                "position:absolute;left:-99999px;top:0;pointer-events:none;visibility:hidden",
            );
            let _ = box_el.set_attribute("aria-hidden", "true");
            let mut probes = Vec::new();
            for (key, (font, skew)) in wanted {
                let (Some(probe), Some(mark), Some(letter)) =
                    (element("div", ""), element("span", ""), element("span", ""))
                else {
                    continue;
                };
                let _ = probe.set_attribute(
                    "style",
                    &format!("position:absolute;left:0;top:0;white-space:pre;{font}"),
                );
                let _ = mark.set_attribute("style", "display:inline-block;width:0;height:0");
                letter.set_text_content(Some("H"));
                append(&probe, &mark);
                append(&probe, &letter);
                append(&box_el, &probe);
                probes.push((key, skew, probe, mark));
            }
            let _ = body.append_child(&box_el);
            for (key, skew, probe, mark) in probes {
                let top =
                    mark.get_bounding_client_rect().top() - probe.get_bounding_client_rect().top();
                CANVAS.with(|c| {
                    c.borrow_mut()
                        .metrics
                        .insert(key, if skew { (top - 500.0) / 1000.0 } else { top });
                });
            }
            box_el.remove();
        }
    }
    let mut moves = Vec::new();
    for (el, root, cs, line, size, sk, ok) in records {
        let metrics = CANVAS.with(|c| {
            let c = c.borrow();
            Some((*c.metrics.get(&sk)?, *c.metrics.get(&ok)?))
        });
        let Some((skew, offset)) = metrics else {
            continue;
        };
        let br = root.get_bounding_client_rect();
        let scale = root
            .dyn_ref::<HtmlElement>()
            .map(|e| br.width() / f64::from(e.offset_width()).max(1.0))
            .unwrap_or_else(zoom);
        if scale <= 0.0 {
            continue;
        }
        let top = (el.get_bounding_client_rect().top() - br.top()) / scale
            + number(&property(&cs, "padding-top")).unwrap_or(0.0)
            + number(&property(&cs, "border-top-width")).unwrap_or(0.0);
        let delta = (top + line / 2.0 + skew * size + 0.1).round() - (top.round() + offset);
        if delta != 0.0 && delta.abs() <= 2.0 {
            moves.push((el, delta));
        }
    }
    for (el, d) in moves {
        set_css(&el, "translate", &format!("0px {d}px"));
    }
}

fn screen_radius(el: &Element) -> String {
    let s = computed(el);
    let z = zoom();
    [
        "border-top-left-radius",
        "border-top-right-radius",
        "border-bottom-right-radius",
        "border-bottom-left-radius",
    ]
    .iter()
    .map(|key| {
        property(&s, key)
            .split_whitespace()
            .map(|p| {
                if p.ends_with("px") {
                    px(number(p).unwrap_or(0.0) * z)
                } else {
                    p.to_string()
                }
            })
            .collect::<Vec<_>>()
            .join(" ")
    })
    .collect::<Vec<_>>()
    .join(" ")
}
fn size_mode(node: &Value, parent: Option<&Value>, horizontal: bool) -> &'static str {
    let key = if horizontal { "width" } else { "height" };
    let value = style_value(node, key);
    if string(node, "type") == "artboard" {
        return if value == "fit-content" { "Fit " } else { "" };
    }
    if value.ends_with("px") || node["styles"][key].is_number() {
        return "";
    }
    let p = parent.cloned().unwrap_or(Value::Null);
    let flex = style_value(&p, "display").contains("flex");
    let main = flex && horizontal != style_value(&p, "flexDirection").contains("column");
    if value == "100%" || (main && style_value(node, "flexGrow") == "1") {
        return "Fill ";
    }
    if flex
        && !main
        && value.is_empty()
        && style_value(node, "position") != "absolute"
        && (style_value(node, "alignSelf") == "stretch"
            || (style_value(node, "alignSelf").is_empty()
                && matches!(style_value(&p, "alignItems"), "" | "stretch")))
    {
        return "Fill ";
    }
    if !flex
        && horizontal
        && value.is_empty()
        && !string(node, "type").starts_with("svg")
        && style_value(node, "position") != "absolute"
        && style_value(node, "display") != "inline-block"
    {
        return "Fill ";
    }
    if string(node, "type") == "text" {
        ""
    } else {
        "Fit "
    }
}
fn overlay_box(host: &Element, class: &str, r: Rect, radius: Option<&str>) -> Option<Element> {
    let el = element("div", class)?;
    rect_style(&el, r);
    if let Some(radius) = radius {
        set_css(&el, "border-radius", radius);
    }
    append(host, &el);
    Some(el)
}
fn draw_overlay() {
    let Some(host) = dom::el("selection") else {
        return;
    };
    host.set_inner_html("");
    let selection = current_selection();
    let (hover, busy, editing) = CANVAS.with(|c| {
        let c = c.borrow();
        (c.hover.clone(), c.gesture.is_some(), c.editing.is_some())
    });
    let hovered = hover.clone();
    if let Some(hover_box) = dom::el("hover-box") {
        set_css(&hover_box, "display", "none");
        if let Some(id) = hover.filter(|id| !selection.contains(id) && !busy && !editing) {
            if let Some(el) = element_for(&id).filter(visible) {
                rect_style(&hover_box, screen_rect(&el));
                set_css(&hover_box, "border-radius", &screen_radius(&el));
                set_css(&hover_box, "display", "block");
            }
        }
    }
    // Boards holding the selection or the pointer keep their name visible at any zoom.
    let context: HashSet<String> = selection
        .iter()
        .chain(hovered.iter())
        .filter_map(|id| {
            let board = element_for(id)?.closest("[data-board]").ok().flatten()?;
            board.get_attribute("data-board")
        })
        .collect();
    for (id, b) in active_boards() {
        let selected = selection.contains(&id);
        toggle(&b.el, "selected", selected);
        toggle(&b.label, "selected", selected);
        toggle(&b.label, "context", context.contains(&id));
    }
    if editing {
        return;
    }
    let selected: Vec<(String, Element, Rect)> = selection
        .iter()
        .filter_map(|id| {
            let el = element_for(id)?;
            if !visible(&el) {
                return None;
            }
            let r = screen_rect(&el);
            Some((id.clone(), el, r))
        })
        .collect();
    let Some(bounds) = geometry::union(selected.iter().map(|(_, _, r)| *r)) else {
        return;
    };
    for (_, el, r) in &selected {
        overlay_box(
            &host,
            if selected.len() > 1 {
                "sel secondary"
            } else {
                "sel"
            },
            *r,
            Some(&screen_radius(el)),
        );
    }
    if selected.len() > 1 {
        overlay_box(&host, "sel", bounds, None);
    }
    let single = if selected.len() == 1 {
        state::node(&selected[0].0)
    } else {
        None
    };
    let parent = if selected.len() == 1 {
        state::parent(&selected[0].0)
    } else {
        None
    };
    let vector = single
        .as_ref()
        .map(|n| string(n, "type") == "svg-element")
        .unwrap_or(false);
    let cs = if selected.len() == 1 && !vector {
        computed(&selected[0].1)
    } else {
        None
    };
    let width = number(&property(&cs, "width")).unwrap_or(bounds.w / zoom());
    let height = number(&property(&cs, "height")).unwrap_or(bounds.h / zoom());
    if let Some(badge) = element("div", "size-badge") {
        let x = single
            .as_ref()
            .filter(|_| !vector)
            .map(|n| size_mode(n, parent.as_ref(), true))
            .unwrap_or("");
        let y = single
            .as_ref()
            .filter(|_| !vector)
            .map(|n| size_mode(n, parent.as_ref(), false))
            .unwrap_or("");
        badge.set_text_content(Some(&format!("{x}{} × {y}{}", fmt(width), fmt(height))));
        set_css(&badge, "left", &px(bounds.center().x));
        set_css(&badge, "top", &px(bounds.bottom()));
        append(&host, &badge);
    }
    if let Some(node) = &single {
        if style_value(node, "display").contains("flex") && !busy {
            spacing_marks(&host, &selected[0].1);
        }
        if let Some(parent) =
            parent.filter(|p| !matches!(string(p, "type"), "" | "artboard" | "page"))
        {
            if let Some(el) = element_for(string(&parent, "id")) {
                overlay_box(&host, "parent-outline", screen_rect(&el), None);
            }
        }
        if !locked(&selected[0].0) && !vector {
            for (name, x, y, cursor) in [
                ("nw", bounds.x, bounds.y, "nwse-resize"),
                ("ne", bounds.right(), bounds.y, "nesw-resize"),
                ("sw", bounds.x, bounds.bottom(), "nesw-resize"),
                ("se", bounds.right(), bounds.bottom(), "nwse-resize"),
            ] {
                if let Some(el) = element("div", "handle") {
                    let _ = el.set_attribute("data-handle", name);
                    set_css(&el, "left", &px(x));
                    set_css(&el, "top", &px(y));
                    set_css(&el, "cursor", cursor);
                    append(&host, &el);
                }
            }
            for (name, r, cursor) in [
                (
                    "n",
                    Rect {
                        x: bounds.x + 6.0,
                        y: bounds.y - 3.0,
                        w: (bounds.w - 12.0).max(0.0),
                        h: 6.0,
                    },
                    "ns-resize",
                ),
                (
                    "s",
                    Rect {
                        x: bounds.x + 6.0,
                        y: bounds.bottom() - 3.0,
                        w: (bounds.w - 12.0).max(0.0),
                        h: 6.0,
                    },
                    "ns-resize",
                ),
                (
                    "w",
                    Rect {
                        x: bounds.x - 3.0,
                        y: bounds.y + 6.0,
                        w: 6.0,
                        h: (bounds.h - 12.0).max(0.0),
                    },
                    "ew-resize",
                ),
                (
                    "e",
                    Rect {
                        x: bounds.right() - 3.0,
                        y: bounds.y + 6.0,
                        w: 6.0,
                        h: (bounds.h - 12.0).max(0.0),
                    },
                    "ew-resize",
                ),
            ] {
                if let Some(el) = overlay_box(&host, "edge", r, None) {
                    let _ = el.set_attribute("data-handle", name);
                    set_css(&el, "cursor", cursor);
                }
            }
        }
    }
}
fn spacing_marks(host: &Element, el: &Element) {
    let r = screen_rect(el);
    let cs = computed(el);
    let z = zoom();
    let column = property(&cs, "flex-direction").contains("column");
    let mark = |x: f64, y: f64, vertical: bool| {
        if let Some(el) = element(
            "div",
            if vertical {
                "space-mark v"
            } else {
                "space-mark"
            },
        ) {
            set_css(&el, "left", &px(x));
            set_css(&el, "top", &px(y));
            append(host, &el);
        }
    };
    for (key, horizontal, start) in [
        ("padding-top", false, true),
        ("padding-bottom", false, false),
        ("padding-left", true, true),
        ("padding-right", true, false),
    ] {
        let padding = number(&property(&cs, key)).unwrap_or(0.0) * z;
        if padding < 2.0 {
            continue;
        }
        if horizontal {
            mark(
                if start {
                    r.x + padding / 2.0
                } else {
                    r.right() - padding / 2.0
                },
                r.center().y,
                true,
            );
        } else {
            mark(
                r.center().x,
                if start {
                    r.y + padding / 2.0
                } else {
                    r.bottom() - padding / 2.0
                },
                false,
            );
        }
    }
    if !matches!(property(&cs, "flex-wrap").as_str(), "nowrap" | "") {
        return;
    }
    let list: Vec<Rect> = (0..el.children().length())
        .filter_map(|i| {
            let child = el.children().item(i)?;
            if !child.has_attribute("data-id")
                || !visible(&child)
                || property(&computed(&child), "position") == "absolute"
            {
                return None;
            }
            Some(screen_rect(&child))
        })
        .collect();
    for pair in list.windows(2) {
        let a = pair[0];
        let b = pair[1];
        let gap = if column {
            b.y - a.bottom()
        } else {
            b.x - a.right()
        };
        if gap >= 4.0 {
            if column {
                mark(r.center().x, a.bottom() + gap / 2.0, false);
            } else {
                mark(a.right() + gap / 2.0, r.center().y, true);
            }
        }
    }
}
fn render_pins() {
    let Some(overlay) = dom::el("overlay") else {
        return;
    };
    for el in all_in(&overlay, ".comment-pin") {
        el.remove();
    }
    let threads = state::read(|s| {
        if s.tool == "comment" {
            s.file
                .get("comments")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        } else {
            vec![]
        }
    });
    let (_, page_id, _) = context();
    for (i, thread) in threads
        .iter()
        .filter(|t| string(t, "pageId") == page_id)
        .enumerate()
    {
        let id = string(thread, "nodeId");
        let Some(el) = element_for(id).filter(visible) else {
            continue;
        };
        let r = screen_rect(&el);
        let Some(pin) = element(
            "button",
            if string(thread, "status") == "resolved" {
                "comment-pin resolved"
            } else {
                "comment-pin"
            },
        ) else {
            continue;
        };
        let _ = pin.set_attribute("type", "button");
        let _ = pin.set_attribute("data-canvas-comment", id);
        let _ = pin.set_attribute("data-comment-thread", string(thread, "id"));
        let _ = pin.set_attribute(
            "aria-label",
            &format!(
                "Comment {}{}",
                i + 1,
                if string(thread, "status") == "resolved" {
                    " (resolved)"
                } else {
                    ""
                }
            ),
        );
        pin.set_text_content(Some(&(i + 1).to_string()));
        set_css(&pin, "left", &px(r.right() - 6.0));
        set_css(&pin, "top", &px(r.y + 6.0));
        append(&overlay, &pin);
    }
}

fn locked(id: &str) -> bool {
    fn visit(node: &Value, id: &str, inherited: bool) -> Option<bool> {
        let locked = inherited
            || node["locked"].as_bool().unwrap_or(false)
            || node["hidden"].as_bool().unwrap_or(false);
        if string(node, "id") == id {
            return Some(locked);
        }
        for key in ["pages", "children"] {
            for child in node
                .get(key)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                if let Some(found) = visit(child, id, locked) {
                    return Some(found);
                }
            }
        }
        None
    }
    state::read(|s| visit(&s.file, id, false).unwrap_or(true))
}
fn path_at(target: &Element) -> Vec<String> {
    let Some(world) = dom::el("world") else {
        return vec![];
    };
    let mut ids = Vec::new();
    let mut current = target.closest("[data-id]").ok().flatten();
    while let Some(el) = current {
        if !world.contains(Some(&el)) {
            break;
        }
        if let Some(id) = el.get_attribute("data-id") {
            ids.push(id);
        }
        current = el
            .parent_element()
            .and_then(|p| p.closest("[data-id]").ok().flatten());
    }
    ids.reverse();
    ids
}
fn target_path(target: &Element) -> Vec<String> {
    if let Some(label) = target.closest("[data-board-label]").ok().flatten() {
        return label
            .get_attribute("data-board-label")
            .into_iter()
            .collect();
    }
    if target.closest(".board-content").ok().flatten().is_some() {
        path_at(target)
    } else {
        vec![]
    }
}
fn pick_target(path: &[String], deep: bool, drill: bool) -> Option<String> {
    let eligible: Vec<&String> = path.iter().filter(|id| !locked(id)).collect();
    if eligible.is_empty() {
        return None;
    }
    if deep {
        return eligible.last().map(|id| (*id).clone());
    }
    let selection = current_selection();
    if let Some(current) = selection.first() {
        if let Some(index) = eligible.iter().position(|id| *id == current) {
            return eligible
                .get(if drill {
                    (index + 1).min(eligible.len() - 1)
                } else {
                    index
                })
                .map(|id| (*id).clone());
        }
        if let Some(parent) = state::parent(current) {
            if let Some(depth) = eligible
                .iter()
                .position(|id| id.as_str() == string(&parent, "id"))
            {
                if let Some(sibling) = eligible.get(depth + 1) {
                    return Some((*sibling).clone());
                }
            }
        }
    }
    // An artboard is a container: the first click inside it picks its direct child.
    let skip = eligible
        .first()
        .and_then(|id| state::node(id))
        .map(|n| string(&n, "type") == "artboard")
        .unwrap_or(false);
    eligible
        .get(if skip && eligible.len() > 1 { 1 } else { 0 })
        .map(|id| (*id).clone())
}
fn draw_target(target: &Element) -> Option<DrawTarget> {
    let outer = target.closest(".board").ok().flatten()?;
    let id = outer.get_attribute("data-board")?;
    let node = state::node(&id)?;
    if string(&node, "type") != "artboard" || locked(&id) {
        return None;
    }
    let el = element_for(&id)?;
    let r = screen_rect(&el);
    let mut origin = view().camera.world(Point { x: r.x, y: r.y });
    let cs = computed(&el);
    origin.x += number(&property(&cs, "border-left-width")).unwrap_or(0.0);
    origin.y += number(&property(&cs, "border-top-width")).unwrap_or(0.0);
    Some(DrawTarget { id, origin })
}
fn capture(e: &PointerEvent, kind: GestureKind) {
    let (file_id, page_id, key) = context();
    CANVAS.with(|c| {
        let mut c = c.borrow_mut();
        c.hover = None;
        c.gesture = Some(Gesture {
            pointer: e.pointer_id(),
            file_id,
            page_id,
            key,
            kind,
        });
    });
    if let Some(canvas) = dom::el("canvas") {
        let _ = canvas.set_pointer_capture(e.pointer_id());
    }
    e.prevent_default();
    draw_overlay();
}
fn start_move(e: &PointerEvent) {
    let selection = current_selection();
    let mut items = Vec::new();
    let mut flow = None;
    let page = state::page();
    let roots: HashSet<String> = children(&page)
        .iter()
        .map(|n| string(n, "id").to_string())
        .collect();
    let selected: Vec<String> = selection
        .iter()
        .filter(|id| {
            if locked(id) {
                return false;
            }
            let mut parent = state::parent(id);
            while let Some(p) = parent {
                let pid = string(&p, "id");
                if selection.iter().any(|id| id == pid) {
                    return false;
                }
                parent = state::parent(pid);
            }
            true
        })
        .cloned()
        .collect();
    for id in &selected {
        let Some(node) = state::node(id) else {
            continue;
        };
        if string(&node, "type") == "svg-element" {
            continue;
        }
        let Some(el) = element_for(id) else {
            continue;
        };
        let root = roots.contains(id);
        if root || style_value(&node, "position") == "absolute" {
            let el = if root {
                el.closest(".board").ok().flatten().unwrap_or(el)
            } else {
                el
            };
            let cs = computed(&el);
            let left =
                number(&property(&cs, "left")).unwrap_or_else(|| numeric(&node["styles"]["left"]));
            let top =
                number(&property(&cs, "top")).unwrap_or_else(|| numeric(&node["styles"]["top"]));
            items.push(MoveItem {
                id: id.clone(),
                backup: StyleBackup::new(&el),
                el,
                left,
                top,
            });
        } else if selected.len() == 1 {
            if let Some(parent) = state::parent(id) {
                if let Some(parent_el) = element_for(string(&parent, "id")) {
                    let siblings = children(&parent)
                        .iter()
                        .filter(|n| {
                            string(n, "id") != id
                                && style_value(n, "position") != "absolute"
                                && !n["hidden"].as_bool().unwrap_or(false)
                        })
                        .map(|n| string(n, "id").to_string())
                        .collect();
                    flow = Some(Flow {
                        id: id.clone(),
                        parent: parent_el,
                        siblings,
                    });
                }
            }
        }
    }
    if items.is_empty() && flow.is_none() {
        return;
    }
    capture(
        e,
        GestureKind::Move {
            start: client_point(e),
            zoom: zoom(),
            items,
            flow,
            drop: None,
            moved: false,
        },
    );
}
fn start_resize(e: &PointerEvent, handle: &str) {
    if !matches!(handle, "n" | "e" | "s" | "w" | "nw" | "ne" | "sw" | "se") {
        return;
    }
    let selection = current_selection();
    if selection.len() != 1 {
        return;
    }
    let id = &selection[0];
    if locked(id) {
        return;
    }
    let Some(node) = state::node(id) else {
        return;
    };
    if string(&node, "type") == "svg-element" {
        return;
    }
    let Some(el) = element_for(id) else {
        return;
    };
    let root = children(&state::page())
        .iter()
        .any(|n| string(n, "id") == id);
    let outer = if root {
        el.closest(".board")
            .ok()
            .flatten()
            .unwrap_or_else(|| el.clone())
    } else {
        el.clone()
    };
    let cs = computed(&el);
    let os = computed(&outer);
    let bounds = screen_rect(&el);
    let initial = Rect {
        x: number(&property(&os, "left")).unwrap_or_else(|| numeric(&node["styles"]["left"])),
        y: number(&property(&os, "top")).unwrap_or_else(|| numeric(&node["styles"]["top"])),
        w: number(&property(&cs, "width"))
            .unwrap_or(bounds.w / zoom())
            .max(1.0),
        h: number(&property(&cs, "height"))
            .unwrap_or(bounds.h / zoom())
            .max(1.0),
    };
    let parent = state::parent(id);
    let fixed_flex = parent
        .as_ref()
        .map(|p| {
            style_value(p, "display").contains("flex")
                && if style_value(p, "flexDirection").contains("column") {
                    handle.contains('n') || handle.contains('s')
                } else {
                    handle.contains('e') || handle.contains('w')
                }
        })
        .unwrap_or(false);
    capture(
        e,
        GestureKind::Resize {
            start: client_point(e),
            zoom: zoom(),
            id: id.clone(),
            backups: vec![StyleBackup::new(&el), StyleBackup::new(&outer)],
            el,
            outer,
            initial,
            handle: handle.into(),
            movable: root || style_value(&node, "position") == "absolute",
            next: Map::new(),
            fixed_flex,
        },
    );
}
fn start_draw(e: &PointerEvent, tool: String, target: &Element) {
    let (Some(ghost), Some(world)) = (element("div", "canvas-draw-preview"), dom::el("world"))
    else {
        return;
    };
    let _=ghost.set_attribute("style","position:absolute;border:1px solid var(--accent);background:var(--accent-soft);pointer-events:none");
    append(&world, &ghost);
    let start = world_point(e);
    capture(
        e,
        GestureKind::Draw {
            start,
            rect: Rect {
                x: start.x,
                y: start.y,
                ..Rect::default()
            },
            tool,
            target: draw_target(target),
            ghost,
            dragged: false,
            ordinal: children(&state::page()).len() + 1,
        },
    );
}
fn start_marquee(e: &PointerEvent) {
    let base = if e.shift_key() {
        current_selection()
    } else {
        vec![]
    };
    select_if_changed(base.clone());
    let targets = children(&state::page())
        .iter()
        .filter_map(|n| {
            let id = string(n, "id");
            if locked(id) {
                return None;
            }
            let el = element_for(id).filter(visible)?;
            Some((id.to_string(), screen_rect(&el)))
        })
        .collect();
    capture(
        e,
        GestureKind::Marquee {
            start: event_point(e),
            base,
            targets,
        },
    );
}
fn pointer_down(e: PointerEvent) {
    let Some(target) = dom::target(e.as_ref()) else {
        return;
    };
    if target.closest(".comment-pin").ok().flatten().is_some() {
        return;
    }
    if CANVAS.with(|c| {
        c.borrow()
            .editing
            .as_ref()
            .map(|edit| edit.el.contains(Some(&target)))
            .unwrap_or(false)
    }) {
        return;
    }
    if target
        .closest("button,input,textarea,select,a")
        .ok()
        .flatten()
        .is_some()
        && target.closest(".board-content").ok().flatten().is_none()
    {
        return;
    }
    if is_editing() {
        crate::run(async { finish_editing().await });
    }
    if let Some(canvas) = dom::el("canvas") {
        focus(&canvas);
    }
    if e.pointer_type() == "touch" {
        CANVAS.with(|c| {
            c.borrow_mut()
                .touches
                .insert(e.pointer_id(), event_point(&e));
        });
        let touches: Vec<(i32, Point)> =
            CANVAS.with(|c| c.borrow().touches.iter().map(|(i, p)| (*i, *p)).collect());
        if touches.len() == 2 {
            cancel_gesture();
            let a = touches[0];
            let b = touches[1];
            let start = Point {
                x: (a.1.x + b.1.x) / 2.0,
                y: (a.1.y + b.1.y) / 2.0,
            };
            capture(
                &e,
                GestureKind::Pinch {
                    ids: (a.0, b.0),
                    start,
                    distance: a.1.distance(b.1).max(1.0),
                    camera: view().camera,
                },
            );
            return;
        } else if touches.len() > 2 {
            return;
        }
    }
    if CANVAS.with(|c| c.borrow().gesture.is_some()) {
        return;
    }
    let tool = state::read(|s| s.tool.clone());
    if e.button() == 1 || CANVAS.with(|c| c.borrow().space) || tool == "hand" {
        capture(
            &e,
            GestureKind::Pan {
                start: client_point(&e),
                camera: view().camera,
            },
        );
        if let Some(canvas) = dom::el("canvas") {
            toggle(&canvas, "panning", true);
        }
        return;
    }
    if e.button() != 0 {
        return;
    }
    if let Some(handle) = target
        .closest("[data-handle]")
        .ok()
        .flatten()
        .and_then(|h| h.get_attribute("data-handle"))
    {
        start_resize(&e, &handle);
        return;
    }
    if matches!(tool.as_str(), "frame" | "rectangle" | "text") {
        start_draw(&e, tool, &target);
        return;
    }
    if tool == "pen" {
        pen_down(&e, &target);
        return;
    }
    if tool == "comment" {
        if let Some(id) = target_path(&target).last().cloned() {
            crate::select(vec![id]);
            crate::inspector::open_comments();
            schedule(|| {
                if let Some(input) =
                    dom::el("inspector-comment-input").or_else(|| dom::el("comment-input"))
                {
                    focus(&input);
                }
            });
        } else {
            dom::toast("Click a layer to comment on it", false);
        }
        e.prevent_default();
        return;
    }
    let picked = pick_target(&target_path(&target), e.meta_key() || e.ctrl_key(), false);
    let Some(id) = picked else {
        start_marquee(&e);
        return;
    };
    if e.shift_key() {
        let mut selection = current_selection();
        if selection.contains(&id) {
            selection.retain(|x| x != &id);
        } else {
            selection.push(id);
        }
        crate::select(selection);
        e.prevent_default();
        return;
    }
    if !current_selection().contains(&id) {
        crate::select(vec![id]);
    }
    start_move(&e);
}
fn reorder_target(flow: &Flow, point: Point) -> Option<DropTarget> {
    let cs = computed(&flow.parent);
    let display = property(&cs, "display");
    if !display.contains("flex") && !display.contains("grid") {
        return None;
    }
    let direction = property(&cs, "flex-direction");
    let column = if display.contains("grid") {
        property(&cs, "grid-auto-flow").contains("column")
    } else {
        direction.contains("column")
    };
    let reverse = direction.contains("reverse") ^ (!column && property(&cs, "direction") == "rtl");
    let siblings: Vec<(String, Rect)> = flow
        .siblings
        .iter()
        .filter_map(|id| {
            let el = element_for(id).filter(visible)?;
            Some((id.clone(), screen_rect(&el)))
        })
        .collect();
    let rects: Vec<Rect> = siblings.iter().map(|(_, r)| *r).collect();
    let (i, before) = geometry::reorder(&rects, point, column, reverse)?;
    let r = rects[i];
    let start = before != reverse;
    if let Some(line) = dom::el("drop-line") {
        rect_style(
            &line,
            if column {
                Rect {
                    x: r.x,
                    y: if start { r.y - 1.0 } else { r.bottom() - 1.0 },
                    w: r.w,
                    h: 2.0,
                }
            } else {
                Rect {
                    x: if start { r.x - 1.0 } else { r.right() - 1.0 },
                    y: r.y,
                    w: 2.0,
                    h: r.h,
                }
            },
        );
        set_css(&line, "display", "block");
    }
    Some(DropTarget {
        sibling: siblings[i].0.clone(),
        before,
    })
}
fn pointer_move(e: PointerEvent) {
    if e.pointer_type() == "touch" {
        CANVAS.with(|c| {
            let mut c = c.borrow_mut();
            if let Some(p) = c.touches.get_mut(&e.pointer_id()) {
                *p = event_point(&e);
            }
        });
    }
    let gesture = CANVAS.with(|c| c.borrow().gesture.clone());
    let Some(mut gesture) = gesture else {
        let target = dom::target(e.as_ref());
        let next = if state::read(|s| s.tool == "select") {
            target.and_then(|t| pick_target(&target_path(&t), e.meta_key() || e.ctrl_key(), false))
        } else {
            None
        };
        let changed = CANVAS.with(|c| {
            let mut c = c.borrow_mut();
            if c.hover == next {
                false
            } else {
                c.hover = next;
                true
            }
        });
        if changed {
            draw_overlay();
        }
        return;
    };
    if gesture.pointer != e.pointer_id() && !matches!(gesture.kind, GestureKind::Pinch { .. }) {
        return;
    }
    if gesture.key != context().2 {
        cancel_gesture();
        return;
    }
    e.prevent_default();
    match &mut gesture.kind {
        GestureKind::Pan { start, camera } => {
            let p = client_point(&e);
            update_view(|v| {
                v.camera = Camera {
                    x: camera.x + p.x - start.x,
                    y: camera.y + p.y - start.y,
                    ..*camera
                };
                v.fit_ids = None;
                v.fitted = true;
            });
            apply_view();
        }
        GestureKind::Pinch {
            ids,
            start,
            distance,
            camera,
        } => {
            let pair = CANVAS.with(|c| {
                let c = c.borrow();
                Some((*c.touches.get(&ids.0)?, *c.touches.get(&ids.1)?))
            });
            if let Some((a, b)) = pair {
                let center = Point {
                    x: (a.x + b.x) / 2.0,
                    y: (a.y + b.y) / 2.0,
                };
                let mut next = camera.zoom_at(camera.zoom * a.distance(b) / *distance, *start);
                next.x += center.x - start.x;
                next.y += center.y - start.y;
                update_view(|v| {
                    v.camera = next;
                    v.fit_ids = None;
                    v.fitted = true;
                });
                apply_view();
            }
        }
        GestureKind::Marquee {
            start,
            base,
            targets,
        } => {
            let r = geometry::draw_rect(*start, event_point(&e), false, false);
            if let Some(el) = dom::el("marquee") {
                rect_style(&el, r);
                set_css(&el, "display", "block");
            }
            let mut ids = base.clone();
            for (id, bounds) in targets {
                if bounds.intersects(r) && !ids.contains(id) {
                    ids.push(id.clone());
                }
            }
            select_if_changed(ids);
        }
        GestureKind::Move {
            start,
            zoom,
            items,
            flow,
            drop,
            moved,
        } => {
            let p = client_point(&e);
            if !*moved && p.distance(*start) < 3.0 {
                return;
            }
            *moved = true;
            let mut dx = (p.x - start.x) / *zoom;
            let mut dy = (p.y - start.y) / *zoom;
            if e.shift_key() {
                if dx.abs() >= dy.abs() {
                    dy = 0.0;
                } else {
                    dx = 0.0;
                }
            }
            for item in items {
                set_css(&item.el, "left", &px((item.left + dx).round()));
                set_css(&item.el, "top", &px((item.top + dy).round()));
            }
            if let Some(flow) = flow {
                *drop = reorder_target(flow, event_point(&e));
                if drop.is_none() {
                    if let Some(line) = dom::el("drop-line") {
                        set_css(&line, "display", "none");
                    }
                }
            }
            sync_labels();
            draw_overlay();
            render_pins();
        }
        GestureKind::Resize {
            start,
            zoom,
            el,
            outer,
            initial,
            handle,
            movable,
            next,
            fixed_flex,
            ..
        } => {
            let p = client_point(&e);
            let delta = Point {
                x: (p.x - start.x) / *zoom,
                y: (p.y - start.y) / *zoom,
            };
            let r = geometry::resize(*initial, delta, handle, e.shift_key(), *movable);
            let x = handle.contains('e') || handle.contains('w');
            let y = handle.contains('n') || handle.contains('s');
            for (key, value, enabled, target) in [
                ("width", r.w, x, &*el),
                ("height", r.h, y, &*el),
                ("left", r.x, *movable && handle.contains('w'), &*outer),
                ("top", r.y, *movable && handle.contains('n'), &*outer),
            ] {
                if enabled {
                    let v = px(value);
                    set_css(target, key, &v);
                    next.insert(key.into(), json!(v));
                }
            }
            if *fixed_flex {
                for (json_key, css_key, value) in [
                    ("flexGrow", "flex-grow", "0"),
                    ("flexShrink", "flex-shrink", "0"),
                    ("flexBasis", "flex-basis", "auto"),
                ] {
                    set_css(el, css_key, value);
                    next.insert(json_key.into(), json!(value));
                }
            }
            sync_labels();
            draw_overlay();
            render_pins();
        }
        GestureKind::Draw {
            start,
            rect,
            ghost,
            dragged,
            ..
        } => {
            let end = world_point(&e);
            *rect = geometry::draw_rect(*start, end, e.shift_key(), e.alt_key());
            *dragged |= start.distance(end) * zoom() > 3.0;
            rect_style(ghost, *rect);
        }
        GestureKind::Pen { index } => {
            let q = world_point(&e);
            let z = zoom();
            CANVAS.with(|c| {
                if let Some(pen) = &mut c.borrow_mut().pen {
                    if let Some(point) = pen.points.get_mut(*index) {
                        if point.at.distance(q) * z > 3.0 {
                            point.out = Some(q);
                        }
                    }
                }
            });
            draw_pen();
        }
    }
    CANVAS.with(|c| c.borrow_mut().gesture = Some(gesture));
}
fn hide_gesture_overlays() {
    for id in ["drop-line", "marquee"] {
        if let Some(el) = dom::el(id) {
            set_css(&el, "display", "none");
        }
    }
    if let Some(canvas) = dom::el("canvas") {
        toggle(&canvas, "panning", false);
    }
}
fn cancel_gesture() {
    let gesture = CANVAS.with(|c| c.borrow_mut().gesture.take());
    let Some(gesture) = gesture else {
        return;
    };
    match gesture.kind {
        GestureKind::Move { items, .. } => {
            for item in items {
                item.backup.restore();
            }
        }
        GestureKind::Resize { backups, .. } => {
            for backup in backups {
                backup.restore();
            }
        }
        GestureKind::Draw { ghost, .. } => ghost.remove(),
        GestureKind::Marquee { base, .. } => select_if_changed(base),
        GestureKind::Pen { index } => {
            CANVAS.with(|c| {
                if let Some(pen) = &mut c.borrow_mut().pen {
                    if index < pen.points.len() {
                        pen.points.remove(index);
                    }
                }
            });
            draw_pen();
        }
        _ => {}
    }
    hide_gesture_overlays();
    if let Some(canvas) = dom::el("canvas") {
        let _ = canvas.release_pointer_capture(gesture.pointer);
    }
    sync_labels();
    draw_overlay();
}
fn pointer_up(e: PointerEvent, cancelled: bool) {
    CANVAS.with(|c| {
        c.borrow_mut().touches.remove(&e.pointer_id());
    });
    let matches = CANVAS.with(|c| {
        c.borrow()
            .gesture
            .as_ref()
            .map(|g| g.pointer == e.pointer_id() || matches!(g.kind, GestureKind::Pinch { .. }))
            .unwrap_or(false)
    });
    if !matches {
        return;
    }
    if cancelled {
        cancel_gesture();
        render("gesture-cancelled");
        return;
    }
    let gesture = CANVAS.with(|c| c.borrow_mut().gesture.take());
    let Some(gesture) = gesture else {
        return;
    };
    hide_gesture_overlays();
    if let Some(canvas) = dom::el("canvas") {
        let _ = canvas.release_pointer_capture(e.pointer_id());
    }
    let file = gesture.file_id.clone();
    match gesture.kind {
        GestureKind::Move {
            items,
            flow,
            drop,
            moved,
            ..
        } if moved => {
            if !items.is_empty() {
                let updates:Vec<Value>=items.iter().map(|i|{let cs=css(&i.el);json!({"nodeIds":[i.id],"styles":{"left":property(&cs,"left"),"top":property(&cs,"top")}})}).collect();
                crate::run(async move {
                    let result =
                        api::ui("update_styles", json!({"fileId":file,"updates":updates})).await;
                    if result.is_err() {
                        for item in items {
                            item.backup.restore();
                        }
                    }
                    render("gesture-finished");
                    result.map(|_| ())
                });
            } else if let (Some(flow), Some(drop)) = (flow, drop) {
                let mut change = json!({"nodeId":flow.id});
                change[if drop.before { "before" } else { "after" }] = json!(drop.sibling);
                crate::run(async move {
                    let result =
                        api::ui("move_nodes", json!({"fileId":file,"moves":[change]})).await;
                    render("gesture-finished");
                    result.map(|_| ())
                });
            } else {
                render("gesture-finished");
            }
        }
        GestureKind::Resize {
            id, next, backups, ..
        } if !next.is_empty() => {
            crate::run(async move {
                let result = api::ui(
                    "update_styles",
                    json!({"fileId":file,"updates":[{"nodeIds":[id],"styles":next}]}),
                )
                .await;
                if result.is_err() {
                    for backup in backups {
                        backup.restore();
                    }
                }
                render("gesture-finished");
                result.map(|_| ())
            });
        }
        GestureKind::Draw {
            rect,
            tool,
            target,
            ghost,
            dragged,
            ordinal,
            ..
        } => {
            crate::run(async move {
                let result = commit_draw(
                    &file,
                    &gesture.page_id,
                    &gesture.key,
                    &tool,
                    target,
                    rect,
                    dragged,
                    ordinal,
                )
                .await;
                ghost.remove();
                render("draw-finished");
                result
            });
        }
        GestureKind::Pen { .. } => {
            draw_pen();
        }
        _ => {
            render("gesture-finished");
            schedule_settle();
        }
    }
    draw_overlay();
}
fn created_id(result: &Value) -> Result<String, String> {
    result
        .get("createdNodes")
        .and_then(Value::as_array)
        .and_then(|v| v.first())
        .and_then(|n| n.get("id"))
        .or_else(|| result.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "The server did not return the created layer ID".into())
}
async fn commit_draw(
    file: &str,
    page: &str,
    key: &str,
    tool: &str,
    target: Option<DrawTarget>,
    r: Rect,
    dragged: bool,
    ordinal: usize,
) -> Result<(), String> {
    let x = r.x.round();
    let y = r.y.round();
    let w = r.w.round().max(1.0);
    let h = r.h.round().max(1.0);
    let result = if let Some(target) = target {
        let position = format!(
            "position:absolute;left:{}px;top:{}px",
            (x - target.origin.x).round(),
            (y - target.origin.y).round()
        );
        let content=match tool {
            "text"=>format!("<div layer-name=\"Text\" style=\"{position};font-family:Inter;font-size:24px;line-height:30px;color:#111111{}\">Text</div>",if dragged{format!(";width:{w}px;min-height:{h}px")}else{String::new()}),
            "rectangle"=>format!("<div layer-name=\"Rectangle\" style=\"{position};width:{}px;height:{}px;background-color:#D9D9D9\"></div>",if dragged{w}else{100.0},if dragged{h}else{100.0}),
            _=>format!("<div layer-name=\"Frame\" style=\"{position};display:flex;width:{}px;height:{}px;background-color:#FFFFFF\"></div>",if dragged{w}else{100.0},if dragged{h}else{100.0}),
        };
        api::ui(
            "write_html",
            json!({"fileId":file,"targetNodeId":target.id,"mode":"insert-children","html":content}),
        )
        .await?
    } else if tool == "frame" {
        api::ui("create_artboard",json!({"fileId":file,"pageId":page,"name":format!("Artboard {ordinal}"),"styles":{"width":px(if dragged{w}else{1440.0}),"height":px(if dragged{h}else{900.0}),"left":px(x),"top":px(y),"backgroundColor":"#FFFFFF"}})).await?
    } else {
        dom::toast(
            "Draw inside an artboard, or use the Frame tool (F) to make one",
            false,
        );
        if context().2 == key {
            set_tool("select");
        }
        return Ok(());
    };
    let id = created_id(&result)?;
    if context().2 == key {
        crate::select(vec![id.clone()]);
        if state::read(|s| s.tool == tool) {
            set_tool("select");
        }
        if tool == "text" {
            schedule(move || start_editing(&id));
        }
    }
    Ok(())
}

fn pen_down(e: &PointerEvent, target: &Element) {
    if CANVAS.with(|c| c.borrow().saving_pen.is_some()) {
        return;
    }
    let at = world_point(e);
    if !CANVAS.with(|c| c.borrow().pen.is_some()) {
        let Some(target) = draw_target(target) else {
            dom::toast("Draw paths inside an artboard", false);
            return;
        };
        let Ok(svg) = dom::document().create_element_ns(Some(SVG_NS), "svg") else {
            return;
        };
        let _ = svg.set_attribute("class", "pen-preview");
        svg.set_inner_html("<path class=\"pen-line\"/><g class=\"pen-dots\"></g>");
        if let Some(world) = dom::el("world") {
            append(&world, &svg);
        }
        let (file_id, _, key) = context();
        CANVAS.with(|c| {
            c.borrow_mut().pen = Some(Pen {
                key,
                file_id,
                target,
                points: Vec::new(),
                svg,
            })
        });
    }
    let z = zoom();
    let close = CANVAS.with(|c| {
        c.borrow()
            .pen
            .as_ref()
            .map(|p| p.points.len() > 2 && p.points[0].at.distance(at) * z < 8.0)
            .unwrap_or(false)
    });
    if close {
        e.prevent_default();
        crate::run(async { finish_pen(true).await });
        return;
    }
    let index = CANVAS.with(|c| {
        let mut c = c.borrow_mut();
        let p = c.pen.as_mut().unwrap();
        let index = p.points.len();
        p.points.push(PenPoint { at, out: None });
        index
    });
    capture(e, GestureKind::Pen { index });
    draw_pen();
}
fn draw_pen() {
    let pen = CANVAS.with(|c| c.borrow().pen.clone());
    let Some(pen) = pen else {
        return;
    };
    set_css(
        &pen.svg,
        "display",
        if pen.key == context().2 {
            "block"
        } else {
            "none"
        },
    );
    let z = zoom();
    if let Some(path) = query_in(&pen.svg, ".pen-line") {
        let _ = path.set_attribute("d", &geometry::pen_path(&pen.points, false));
        let _ = path.set_attribute("stroke-width", &(1.5 / z).to_string());
    }
    if let Some(dots) = query_in(&pen.svg, ".pen-dots") {
        let mut markup = String::new();
        for (i, point) in pen.points.iter().enumerate() {
            if let Some(out) = point.out {
                markup.push_str(&format!(
                    "<line x1=\"{}\" y1=\"{}\" x2=\"{}\" y2=\"{}\" stroke-width=\"{}\"/>",
                    point.at.x * 2.0 - out.x,
                    point.at.y * 2.0 - out.y,
                    out.x,
                    out.y,
                    1.0 / z
                ));
            }
            markup.push_str(&format!("<rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" stroke-width=\"{}\" class=\"{}\"/>",point.at.x-3.0/z,point.at.y-3.0/z,6.0/z,6.0/z,1.0/z,if i==0{"first"}else{""}));
        }
        dots.set_inner_html(&markup);
    }
}
fn js_error(error: JsValue) -> String {
    error
        .as_string()
        .or_else(|| {
            js_sys::Reflect::get(&error, &"message".into())
                .ok()?
                .as_string()
        })
        .unwrap_or_else(|| format!("{error:?}"))
}
/// Finish a corner/curve path. A failed save leaves its points and preview intact
/// so Enter, another tool switch, or the parent save flow can retry it.
pub async fn finish_pen(closed: bool) -> Result<(), String> {
    let pending = CANVAS.with(|c| c.borrow().saving_pen.clone());
    if let Some(pending) = pending {
        return JsFuture::from(pending).await.map(|_| ()).map_err(js_error);
    }
    let pen = CANVAS.with(|c| c.borrow().pen.clone());
    let Some(pen) = pen else {
        return Ok(());
    };
    if pen.points.len() < 2 {
        pen.svg.remove();
        CANVAS.with(|c| c.borrow_mut().pen = None);
        return Ok(());
    }
    // A keyboard finish may happen while the last tangent is still captured.
    let capture = CANVAS.with(|c| {
        let mut c = c.borrow_mut();
        if matches!(
            c.gesture.as_ref().map(|g| &g.kind),
            Some(GestureKind::Pen { .. })
        ) {
            c.gesture.take().map(|g| g.pointer)
        } else {
            None
        }
    });
    if let (Some(pointer), Some(canvas)) = (capture, dom::el("canvas")) {
        let _ = canvas.release_pointer_capture(pointer);
    }
    let bounds = geometry::pen_bounds(&pen.points).ok_or("The path has no points")?;
    let local: Vec<PenPoint> = pen
        .points
        .iter()
        .map(|p| PenPoint {
            at: Point {
                x: p.at.x - bounds.x,
                y: p.at.y - bounds.y,
            },
            out: p.out.map(|o| Point {
                x: o.x - bounds.x,
                y: o.y - bounds.y,
            }),
        })
        .collect();
    let path = geometry::pen_path(&local, closed);
    let content=format!("<svg layer-name=\"Path\" width=\"{}\" height=\"{}\" viewBox=\"0 0 {} {}\" fill=\"none\" xmlns=\"http://www.w3.org/2000/svg\" style=\"position:absolute;left:{}px;top:{}px\"><path d=\"{}\" {}stroke=\"#000000\" stroke-width=\"1\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/></svg>",bounds.w,bounds.h,bounds.w,bounds.h,bounds.x-pen.target.origin.x,bounds.y-pen.target.origin.y,path,if closed{"fill=\"#D9D9D9\" "}else{""});
    let promise = future_to_promise(async move {
        let result=api::ui("write_html",json!({"fileId":pen.file_id,"targetNodeId":pen.target.id,"mode":"insert-children","html":content})).await;
        CANVAS.with(|c| c.borrow_mut().saving_pen = None);
        match result {
            Ok(result) => {
                pen.svg.remove();
                CANVAS.with(|c| c.borrow_mut().pen = None);
                if context().2 == pen.key {
                    let id = created_id(&result).map_err(|e| JsValue::from_str(&e))?;
                    crate::select(vec![id]);
                    if state::read(|s| s.tool == "pen") {
                        set_tool_now("select");
                    }
                }
                Ok(JsValue::UNDEFINED)
            }
            Err(error) => {
                draw_pen();
                Err(JsValue::from_str(&error))
            }
        }
    });
    CANVAS.with(|c| c.borrow_mut().saving_pen = Some(promise.clone()));
    JsFuture::from(promise).await.map(|_| ()).map_err(js_error)
}

fn invalidate_board_containing(el: &Element) {
    CANVAS.with(|c| {
        for layer in c.borrow_mut().layers.values_mut() {
            for board in layer.boards.values_mut() {
                if board.content.contains(Some(el)) {
                    board.key.clear();
                }
            }
        }
    });
}
/// Focus a text layer and select its contents without replacing its live DOM.
pub fn start_editing(id: &str) {
    if CANVAS.with(|c| {
        c.borrow()
            .editing
            .as_ref()
            .map(|e| e.id == id && e.key == context().2)
            .unwrap_or(false)
    }) {
        return;
    }
    if is_editing() {
        let id = id.to_string();
        crate::run(async move {
            finish_editing().await?;
            start_editing(&id);
            Ok(())
        });
        return;
    }
    let Some(node) = state::node(id) else {
        return;
    };
    if string(&node, "type") != "text" || locked(id) {
        return;
    }
    let Some(el) = element_for(id) else {
        return;
    };
    let (file_id, _, key) = context();
    let editing = Editing {
        id: id.to_string(),
        file_id,
        key,
        el: el.clone(),
        original: string(&node, "text").to_string(),
        backup: StyleBackup::new(&el),
    };
    let _ = el.set_attribute("contenteditable", "plaintext-only");
    let _ = el.set_attribute("spellcheck", "false");
    let _ = el.set_attribute("role", "textbox");
    let _ = el.set_attribute("aria-multiline", "true");
    set_css(&el, "width", style_value(&node, "width"));
    set_css(&el, "translate", style_value(&node, "translate"));
    CANVAS.with(|c| c.borrow_mut().editing = Some(editing));
    select_if_changed(vec![id.to_string()]);
    focus(&el);
    if let Ok(range) = dom::document().create_range() {
        let _ = range.select_node_contents(&el);
        if let Ok(Some(selection)) = dom::window().get_selection() {
            let _ = selection.remove_all_ranges();
            let _ = selection.add_range(&range);
        }
    }
    draw_overlay();
}
fn editing_text(edit: &Editing) -> String {
    let text = edit
        .el
        .dyn_ref::<HtmlElement>()
        .map(HtmlElement::inner_text)
        .unwrap_or_else(|| edit.el.text_content().unwrap_or_default());
    let text = text.replace("\r\n", "\n");
    text.strip_suffix('\n').unwrap_or(&text).to_string()
}
/// Concurrent callers await the same save. On failure the user's draft remains
/// editable, and the error is returned to the shared recoverable-error UI.
pub async fn finish_editing() -> Result<(), String> {
    let pending = CANVAS.with(|c| c.borrow().saving_edit.clone());
    if let Some(pending) = pending {
        return JsFuture::from(pending).await.map(|_| ()).map_err(js_error);
    }
    let editing = CANVAS.with(|c| c.borrow().editing.clone());
    let Some(edit) = editing else {
        return Ok(());
    };
    let text = editing_text(&edit);
    let _ = edit.el.set_attribute("contenteditable", "false");
    if text == edit.original {
        CANVAS.with(|c| c.borrow_mut().editing = None);
        let _ = edit.el.remove_attribute("contenteditable");
        edit.backup.restore();
        invalidate_board_containing(&edit.el);
        render("editing-finished");
        return Ok(());
    }
    let promise = future_to_promise(async move {
        let result = api::ui(
            "set_text_content",
            json!({"fileId":edit.file_id,"updates":[{"nodeId":edit.id,"textContent":text}]}),
        )
        .await;
        CANVAS.with(|c| c.borrow_mut().saving_edit = None);
        match result {
            Ok(_) => {
                CANVAS.with(|c| c.borrow_mut().editing = None);
                let _ = edit.el.remove_attribute("contenteditable");
                invalidate_board_containing(&edit.el);
                render("editing-finished");
                Ok(JsValue::UNDEFINED)
            }
            Err(error) => {
                let _ = edit.el.set_attribute("contenteditable", "plaintext-only");
                if context().2 == edit.key {
                    focus(&edit.el);
                }
                draw_overlay();
                Err(JsValue::from_str(&error))
            }
        }
    });
    CANVAS.with(|c| c.borrow_mut().saving_edit = Some(promise.clone()));
    JsFuture::from(promise).await.map(|_| ()).map_err(js_error)
}
fn sync_tool_class(canvas: &Element) {
    let tool = state::read(|s| s.tool.clone());
    for name in [
        "select",
        "hand",
        "frame",
        "rectangle",
        "text",
        "pen",
        "comment",
    ] {
        toggle(canvas, &format!("tool-{name}"), tool == name);
    }
    toggle(canvas, "space", CANVAS.with(|c| c.borrow().space));
}
fn set_tool_now(tool: &str) {
    state::update(|s| s.tool = tool.into());
    if let Some(canvas) = dom::el("canvas") {
        sync_tool_class(&canvas);
    }
    CANVAS.with(|c| c.borrow_mut().hover = None);
    crate::render("tool");
    render_pins();
}
pub fn set_tool(tool: &str) {
    let tool = if matches!(
        tool,
        "select" | "hand" | "frame" | "rectangle" | "text" | "pen" | "comment"
    ) {
        tool
    } else {
        "select"
    };
    if CANVAS.with(|c| c.borrow().pen.is_some()) && tool != "pen" {
        let tool = tool.to_string();
        crate::run(async move {
            finish_pen(false).await?;
            set_tool_now(&tool);
            Ok(())
        });
        return;
    }
    if is_editing() {
        let tool = tool.to_string();
        crate::run(async move {
            finish_editing().await?;
            set_tool_now(&tool);
            Ok(())
        });
        return;
    }
    cancel_gesture();
    set_tool_now(tool);
}
fn double_click(event: Event) {
    if state::read(|s| s.tool != "select") || is_editing() {
        return;
    }
    let Some(e) = event.dyn_ref::<web_sys::MouseEvent>() else {
        return;
    };
    let Some(hit) = dom::document().element_from_point(e.client_x() as f32, e.client_y() as f32)
    else {
        return;
    };
    if let Some(id) = pick_target(&target_path(&hit), false, true) {
        crate::select(vec![id.clone()]);
        if state::node(&id)
            .map(|n| string(&n, "type") == "text")
            .unwrap_or(false)
        {
            start_editing(&id);
        }
        event.prevent_default();
    }
}
fn wheel(event: Event) {
    let Some(e) = event.dyn_ref::<WheelEvent>() else {
        return;
    };
    event.prevent_default();
    let factor = match e.delta_mode() {
        1 => 16.0,
        2 => area().h.max(1.0),
        _ => 1.0,
    };
    let dx = e.delta_x() * factor;
    let dy = e.delta_y() * factor;
    if e.ctrl_key() || e.meta_key() {
        let factor = if e.ctrl_key() && !e.meta_key() && dy.abs() < 50.0 {
            0.01
        } else {
            0.002
        };
        zoom_at(
            zoom() * (-dy * factor).exp(),
            screen_point(e.client_x() as f64, e.client_y() as f64),
        );
    } else {
        update_view(|v| {
            v.fit_ids = None;
            v.fitted = true;
            v.camera.x -= if e.shift_key() && dx == 0.0 { dy } else { dx };
            v.camera.y -= if e.shift_key() && dx == 0.0 { 0.0 } else { dy };
        });
        apply_view();
    }
}
fn key_down(event: Event) {
    let Some(e) = event.dyn_ref::<KeyboardEvent>() else {
        return;
    };
    if e.is_composing() {
        return;
    }
    if dom::query("#dialog[open]").is_some() {
        return;
    }
    let editing_target = dom::target(&event)
        .map(|target| {
            CANVAS.with(|c| {
                c.borrow()
                    .editing
                    .as_ref()
                    .map(|edit| edit.el.contains(Some(&target)))
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false);
    if editing_target {
        if e.key() == "Escape" || (e.key() == "Enter" && (e.meta_key() || e.ctrl_key())) {
            event.prevent_default();
            event.stop_immediate_propagation();
            crate::run(async {
                finish_editing().await?;
                if let Some(canvas) = dom::el("canvas") {
                    focus(&canvas);
                }
                Ok(())
            });
        }
        return;
    }
    if typing(&event) {
        return;
    }
    if CANVAS.with(|c| c.borrow().pen.is_some()) && matches!(e.key().as_str(), "Enter" | "Escape") {
        event.prevent_default();
        event.stop_immediate_propagation();
        crate::run(async { finish_pen(false).await });
        return;
    }
    if e.key() == "Escape" && CANVAS.with(|c| c.borrow().gesture.is_some()) {
        event.prevent_default();
        event.stop_immediate_propagation();
        cancel_gesture();
        render("gesture-cancelled");
        return;
    }
    if e.code() == "Space" && !e.repeat() {
        CANVAS.with(|c| c.borrow_mut().space = true);
        if let Some(canvas) = dom::el("canvas") {
            toggle(&canvas, "space", true);
            let active = dom::document().active_element();
            if active
                .as_ref()
                .map(|a| canvas.contains(Some(a)) || a.tag_name() == "BODY")
                .unwrap_or(true)
            {
                event.prevent_default();
            }
        }
    }
}
fn clear_space() {
    CANVAS.with(|c| c.borrow_mut().space = false);
    if let Some(canvas) = dom::el("canvas") {
        toggle(&canvas, "space", false);
    }
}

/// Install delegated, persistent native DOM listeners exactly once.
pub fn init() {
    let Some(canvas) = dom::el("canvas") else {
        return;
    };
    let already = CANVAS.with(|c| {
        let mut c = c.borrow_mut();
        if c.initialized {
            true
        } else {
            c.initialized = true;
            false
        }
    });
    if already {
        return;
    }
    if let Some(style) = style_element("rust-canvas-base") {
        style.set_text_content(Some(&format!("{BASE_CSS}@keyframes canvas-arrival{{from{{opacity:0;outline:1.5px solid #0c8ce9}}to{{opacity:1;outline:1.5px solid transparent}}}}.canvas-arrived{{animation:canvas-arrival 800ms ease-out}}@media(prefers-reduced-motion:reduce){{.canvas-arrived{{animation:none}}}}")));
    }
    // Interactive comment buttons must be available to assistive technology.
    if let Some(overlay) = dom::el("overlay") {
        let _ = overlay.remove_attribute("aria-hidden");
    }
    for id in ["selection", "hover-box", "marquee", "drop-line"] {
        if let Some(el) = dom::el(id) {
            let _ = el.set_attribute("aria-hidden", "true");
        }
    }
    dom::listen(canvas.as_ref(), "pointerdown", |e| {
        if let Ok(e) = e.dyn_into::<PointerEvent>() {
            pointer_down(e);
        }
    });
    dom::listen(dom::document().as_ref(), "pointermove", |e| {
        if let Ok(e) = e.dyn_into::<PointerEvent>() {
            pointer_move(e);
        }
    });
    dom::listen(dom::document().as_ref(), "pointerup", |e| {
        if let Ok(e) = e.dyn_into::<PointerEvent>() {
            pointer_up(e, false);
        }
    });
    dom::listen(dom::document().as_ref(), "pointercancel", |e| {
        if let Ok(e) = e.dyn_into::<PointerEvent>() {
            pointer_up(e, true);
        }
    });
    dom::listen(canvas.as_ref(), "lostpointercapture", |e| {
        if let Ok(e) = e.dyn_into::<PointerEvent>() {
            pointer_up(e, true);
        }
    });
    dom::listen(canvas.as_ref(), "pointerleave", |_| {
        let changed = CANVAS.with(|c| c.borrow_mut().hover.take().is_some());
        if changed {
            draw_overlay();
        }
    });
    dom::listen(canvas.as_ref(), "dblclick", double_click);
    dom::listen(canvas.as_ref(), "wheel", wheel);
    dom::listen(canvas.as_ref(), "click", |e| {
        if let Some(pin) = dom::closest(&e, "[data-canvas-comment]") {
            if let Some(id) = pin.get_attribute("data-canvas-comment") {
                e.prevent_default();
                e.stop_propagation();
                crate::select(vec![id]);
                crate::inspector::open_comments();
                if let Some(thread) = pin.get_attribute("data-comment-thread") {
                    let selector = format!(
                        "#inspector {}",
                        id_selector("data-inspector-thread", &thread)
                    );
                    if let Some(el) = dom::query(&selector) {
                        el.scroll_into_view();
                    }
                }
            }
        } else if dom::closest(&e, ".board-content a").is_some() {
            e.prevent_default();
        }
    });
    dom::listen(canvas.as_ref(), "dragstart", |e| {
        if dom::closest(&e, ".board-content").is_some() {
            e.prevent_default();
        }
    });
    dom::listen(canvas.as_ref(), "focusout", |e| {
        let target = dom::target(&e);
        let editing = CANVAS.with(|c| c.borrow().editing.clone());
        if let (Some(target), Some(editing)) = (target, editing) {
            if editing.el == target {
                crate::run(async { finish_editing().await });
            }
        }
    });
    dom::listen(canvas.as_ref(), "keydown", |e| {
        if typing(&e) {
            e.stop_propagation();
        }
    });
    // Capture precedes the parent's general shortcuts, particularly Enter/Escape
    // during a pen session. All bindings are Rust closures over native events.
    let key = Closure::wrap(Box::new(key_down) as Box<dyn FnMut(Event)>);
    let _ = dom::document().add_event_listener_with_callback_and_bool(
        "keydown",
        key.as_ref().unchecked_ref(),
        true,
    );
    key.forget();
    dom::listen(dom::window().as_ref(), "keyup", |e| {
        if e.dyn_ref::<KeyboardEvent>()
            .map(|e| e.code() == "Space")
            .unwrap_or(false)
        {
            clear_space();
        }
    });
    dom::listen(dom::window().as_ref(), "blur", |_| {
        clear_space();
        cancel_gesture();
        CANVAS.with(|c| c.borrow_mut().touches.clear());
    });
    dom::listen(dom::window().as_ref(), "resize", |_| resize_viewport());
    // Bind the native ResizeObserver through js-sys because the shared web-sys
    // feature list is owned by the main worker. No JavaScript source is created.
    let observer = js_sys::Reflect::get(dom::window().as_ref(), &"ResizeObserver".into())
        .ok()
        .and_then(|v| v.dyn_into::<js_sys::Function>().ok());
    if let Some(constructor) = observer {
        let callback = Closure::wrap(Box::new(resize_viewport) as Box<dyn FnMut()>);
        let args = js_sys::Array::new();
        args.push(callback.as_ref());
        if let Ok(observer) = js_sys::Reflect::construct(&constructor, &args) {
            let observe = js_sys::Reflect::get(&observer, &"observe".into())
                .ok()
                .and_then(|v| v.dyn_into::<js_sys::Function>().ok());
            if let Some(observe) = observe {
                let _ = observe.call1(&observer, canvas.as_ref());
                CANVAS.with(|c| {
                    let mut c = c.borrow_mut();
                    c.observer = Some(observer);
                    c.observer_callback = Some(callback);
                });
            }
        }
    }
    if let Ok(fonts) = js_sys::Reflect::get(dom::document().as_ref(), &"fonts".into()) {
        if let Ok(target) = fonts.dyn_into::<EventTarget>() {
            dom::listen(&target, "loadingdone", |_| {
                CANVAS.with(|c| c.borrow_mut().metrics.clear());
                schedule_settle();
            });
        }
    }
    sync_tool_class(&canvas);
}
