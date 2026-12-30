//! The Prometheus text format 0.0.4, as `spec/debugging.md` section 12 writes it: Bead's own
//! families and an application's go through the one writer here, which knows neither.

use core::fmt;

/// A family as its group opens: its name, its help and its type.
#[derive(Debug, Clone, Copy)]
pub(super) struct FamilyHead<'text> {
    pub(super) name: &'text str,
    pub(super) help: &'text str,
    pub(super) kind: &'static str,
}

/// What writes an exposition's families, each handed whole.
pub(super) trait ExpositionWriter<'text> {
    /// Takes a family's lines, each a series; one with none is not written.
    fn write(&mut self, head: FamilyHead<'text>, lines: Vec<String>);

    /// A series as it is written, which tells it from another: its name, and its labels in their order.
    fn series_of(&self, name: &str, labels: &[(&str, &str)]) -> String;

    /// A series' line, its value an application's.
    fn line_of(&self, series: &str, value: f64) -> String;
}

/// An exposition's text: every family taken, in the order of their names; empty where none holds a
/// series.
#[derive(Debug, Default)]
pub(super) struct ExpositionText<'text> {
    families: Vec<(FamilyHead<'text>, Vec<String>)>,
}

impl<'text> ExpositionWriter<'text> for ExpositionText<'text> {
    fn write(&mut self, head: FamilyHead<'text>, lines: Vec<String>) {
        if !lines.is_empty() {
            self.families.push((head, lines));
        }
    }

    fn series_of(&self, name: &str, labels: &[(&str, &str)]) -> String {
        if labels.is_empty() {
            return name.to_owned();
        }

        let pairs = labels
            .iter()
            .map(|(label, value)| format!("{label}=\"{}\"", label_value_of(value)))
            .collect::<Vec<_>>();

        format!("{name}{{{}}}", pairs.join(","))
    }

    fn line_of(&self, series: &str, value: f64) -> String {
        format!("{series} {}", number_of(value))
    }
}

impl fmt::Display for ExpositionText<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut ordered = self.families.iter().collect::<Vec<_>>();

        ordered.sort_by_key(|(head, _)| head.name);

        for (head, lines) in ordered {
            writeln!(formatter, "# HELP {} {}", head.name, help_of(head.help))?;
            writeln!(formatter, "# TYPE {} {}", head.name, head.kind)?;

            for line in lines {
                writeln!(formatter, "{line}")?;
            }
        }

        Ok(())
    }
}

// a help as 0.0.4 writes one: `\` and line feed escaped
fn help_of(help: &str) -> String {
    help.replace('\\', "\\\\").replace('\n', "\\n")
}

/// A label's value as 0.0.4 writes one: `\`, `"` and line feed escaped.
pub(super) fn label_value_of(value: &str) -> String {
    help_of(value).replace('"', "\\\"")
}

// an application's value (12.5): ECMAScript's own string for a finite double, else 0.0.4's word for it
fn number_of(value: f64) -> String {
    if value.is_nan() {
        "NaN".to_owned()
    } else if value.is_infinite() {
        if value > 0.0 { "+Inf" } else { "-Inf" }.to_owned()
    } else {
        ryu_js::Buffer::new().format_finite(value).to_owned()
    }
}
