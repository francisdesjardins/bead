//! What an application hands to an exposition (`spec/debugging.md` 12.8): its samples, a family at
//! a time, and which of them the exposition leaves out (12.9).

use std::collections::{BTreeMap, HashSet};

use super::exposition_writer::{ExpositionWriter, FamilyHead};
use super::families::{MetricFamilies, MetricFamily};
use crate::failures::errors::ProgrammerError;

#[cfg(test)]
mod tests;

const LEFT_OUT: FamilyHead<'static> = FamilyHead {
    name: "bead_exposition_samples_left_out",
    help: "Samples handed for a family that this exposition leaves out.",
    kind: "gauge",
};

/// One value of a family, under the labels that tell it from the family's others.
#[derive(Debug, Clone, PartialEq)]
pub struct MetricSample {
    value: f64,
    labels: Vec<(String, String)>,
}

impl MetricSample {
    /// A sample of `value`, and no label: any double for a gauge, NaN and the infinities among them;
    /// a counter's is 0 or more.
    #[must_use]
    pub const fn new(value: f64) -> Self {
        Self {
            value,
            labels: Vec::new(),
        }
    }

    /// This sample, under the label `name` its family declares, of `value`.
    #[must_use]
    pub fn label<N: Into<String>, V: Into<String>>(mut self, name: N, value: V) -> Self {
        self.labels.push((name.into(), value.into()));
        self
    }
}

/// A family's samples as the application reads them for one exposition.
///
/// A value it no longer knows is a sample it leaves out, so its series ends there instead of
/// repeating an old value.
#[derive(Debug, Clone)]
pub struct MetricReading {
    family: MetricFamily,
    samples: Vec<MetricSample>,
}

impl MetricReading {
    /// The `samples` of `family`, which the registry the reading is handed to declared.
    #[must_use]
    pub fn new<S: IntoIterator<Item = MetricSample>>(family: &MetricFamily, samples: S) -> Self {
        Self {
            family: family.clone(),
            samples: samples.into_iter().collect(),
        }
    }
}

// a family's samples taken for one exposition
struct Taken<'reading> {
    family: &'reading MetricFamily,
    left_out: u32,
    lines: Vec<String>,
    // each series taken, its name and its labels as they are written
    series: HashSet<String>,
}

impl Taken<'_> {
    fn take<'text>(&mut self, sample: &MetricSample, writer: &impl ExpositionWriter<'text>) {
        // ! asked so that NaN, which compares with nothing, does not count either
        let is_counted = !self.family.is_counter() || sample.value >= 0.0;
        let series = labels_of(self.family, &sample.labels)
            .map(|labels| writer.series_of(self.family.name(), &labels));

        match series {
            Some(series) if is_counted && !self.series.contains(&series) => {
                self.lines.push(writer.line_of(&series, sample.value));
                self.series.insert(series);
            }
            _ => self.left_out = self.left_out.saturating_add(1),
        }
    }
}

// a sample's labels in the order its family declares them; none when they are not its family's
fn labels_of<'held>(
    family: &'held MetricFamily,
    labels: &'held [(String, String)],
) -> Option<Vec<(&'held str, &'held str)>> {
    let names = family.label_names();

    if labels.len() != names.len() {
        return None;
    }

    names
        .iter()
        .map(|name| {
            labels
                .iter()
                .find(|(label, _)| label == name)
                .map(|(_, value)| (name.as_str(), value.as_str()))
        })
        .collect()
}

/// What a registry writes its application's samples by.
pub(super) trait MetricReadings {
    /// Writes `readings` through `writer`, and after them how many samples were left out of each
    /// family handed; a [`ProgrammerError`] for a reading of a family the registry did not declare.
    fn write<'text, W: ExpositionWriter<'text>>(
        &self,
        readings: &'text [MetricReading],
        writer: &mut W,
    ) -> Result<(), ProgrammerError>;
}

/// The readings of a registry's application, of the families that these declared.
pub(super) struct ReadingsOf<'registry, F>(pub(super) &'registry F);

impl<F: MetricFamilies> MetricReadings for ReadingsOf<'_, F> {
    fn write<'text, W: ExpositionWriter<'text>>(
        &self,
        readings: &'text [MetricReading],
        writer: &mut W,
    ) -> Result<(), ProgrammerError> {
        let mut read = BTreeMap::<&str, Taken<'text>>::new();

        for MetricReading { family, samples } in readings {
            if !self.0.declared(family) {
                return Err(ProgrammerError::new(format!(
                    "the metrics registry is handed samples of {}, a family it did not declare",
                    serde_json::to_string(family.name()).unwrap_or_default()
                )));
            }

            let taken = read.entry(family.name()).or_insert_with(|| Taken {
                family,
                left_out: 0,
                lines: Vec::new(),
                series: HashSet::new(),
            });

            for sample in samples {
                taken.take(sample, &*writer);
            }
        }

        let mut left_out = Vec::new();

        for (name, taken) in read {
            let series = writer.series_of(LEFT_OUT.name, &[("family", name)]);

            left_out.push(writer.line_of(&series, f64::from(taken.left_out)));
            writer.write(taken.family.head(), taken.lines);
        }

        writer.write(LEFT_OUT, left_out);

        Ok(())
    }
}
