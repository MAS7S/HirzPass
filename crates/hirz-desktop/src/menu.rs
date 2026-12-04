use eframe::egui::{self, Color32, Rect, RichText, Sense, Stroke, Ui, Vec2};

#[derive(Clone, Copy)]
pub enum Icon {
    Home,
    Grid,
    Tools,
    Person,
    Security,
    Settings,
    Key,
    Import,
}

pub fn icon(ui: &mut Ui, kind: Icon) {
    let (rect, _) = ui.allocate_exact_size(Vec2::splat(27.0), Sense::hover());
    let painter = ui.painter();
    let ink = Color32::from_rgb(126, 102, 218);
    let tint = if ui.visuals().dark_mode {
        Color32::from_rgb(53, 44, 83)
    } else {
        Color32::from_rgb(234, 226, 255)
    };
    painter.rect_filled(rect, 7.0, tint);
    let center = rect.center();
    let p = |x, y| center + egui::vec2(x, y);
    let stroke = Stroke::new(1.55_f32, ink);
    let line = |a, b| {
        painter.line_segment([a, b], stroke);
    };
    match kind {
        Icon::Home => {
            line(p(-7.0, -1.0), p(0.0, -7.0));
            line(p(0.0, -7.0), p(7.0, -1.0));
            line(p(-5.0, -1.0), p(-5.0, 6.0));
            line(p(-5.0, 6.0), p(5.0, 6.0));
            line(p(5.0, 6.0), p(5.0, -1.0));
        }
        Icon::Grid => {
            for x in [-4.0, 4.0] {
                for y in [-4.0, 4.0] {
                    painter.rect_filled(
                        Rect::from_center_size(p(x, y), Vec2::splat(5.0)),
                        1.2,
                        ink,
                    );
                }
            }
        }
        Icon::Person => {
            painter.circle_stroke(p(0.0, -3.5), 3.0, stroke);
            painter.add(egui::Shape::line(
                vec![p(-6.0, 6.0), p(-4.0, 2.0), p(4.0, 2.0), p(6.0, 6.0)],
                stroke,
            ));
        }
        Icon::Security => {
            painter.add(egui::Shape::closed_line(
                vec![
                    p(0.0, -7.0),
                    p(6.0, -4.0),
                    p(5.0, 3.0),
                    p(0.0, 7.0),
                    p(-5.0, 3.0),
                    p(-6.0, -4.0),
                ],
                stroke,
            ));
        }
        Icon::Tools | Icon::Key => {
            painter.circle_stroke(p(-2.5, -2.5), 3.8, stroke);
            line(p(0.0, 0.0), p(6.0, 6.0));
            line(p(3.5, 3.5), p(6.0, 1.0));
        }
        Icon::Settings => {
            painter.circle_stroke(center, 4.0, stroke);
            for (x, y) in [(0.0, 7.0), (0.0, -7.0), (7.0, 0.0), (-7.0, 0.0)] {
                line(p(x * 0.65, y * 0.65), p(x, y));
            }
        }
        Icon::Import => {
            line(p(0.0, -7.0), p(0.0, 2.0));
            line(p(-4.0, -2.0), p(0.0, 2.0));
            line(p(4.0, -2.0), p(0.0, 2.0));
            line(p(-6.0, 5.0), p(6.0, 5.0));
        }
    }
}

pub fn entry(ui: &mut Ui, glyph: Icon, title: &str, subtitle: Option<&str>) -> bool {
    let mut clicked = false;
    ui.group(|ui| {
        ui.set_min_width(180.0);
        ui.horizontal(|ui| {
            icon(ui, glyph);
            ui.vertical(|ui| {
                if subtitle.is_some() {
                    ui.label(RichText::new(title).strong());
                } else {
                    clicked = ui.button(title).clicked();
                }
                if let Some(subtitle) = subtitle {
                    ui.label(RichText::new(subtitle).small().weak());
                }
            });
        });
    });
    clicked
}

pub fn section_title(ui: &mut Ui, title: &str) {
    ui.label(RichText::new(title).size(25.0).strong());
    ui.add_space(7.0);
}
