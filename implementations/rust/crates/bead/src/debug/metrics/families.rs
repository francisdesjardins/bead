//! The families an application declares on its registry (`spec/debugging.md` 7.8): what one is, and
//! what refuses one. Their samples are `readings`'.

use core::fmt;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, PoisonError};

use super::exposition_writer::FamilyHead;
use crate::failures::errors::ProgrammerError;

#[cfg(test)]
mod tests;

/// What a family says of itself.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct MetricFamilyOptions {
    /// What it measures, in a sentence, for whoever reads the text or a dashboard; never blank.
    pub help: String,
    /// The labels each of its samples carries, in the order they are written; none when `None`.
    ///
    /// Prometheus sets `job` and `instance` on every series of a target, and stores a label of
    /// either name as `exported_job` or `exported_instance`.
    pub label_names: Option<Vec<String>>,
}

impl MetricFamilyOptions {
    /// A family's options, its help, and no label.
    #[must_use]
    pub fn new<H: Into<String>>(help: H) -> Self {
        Self {
            help: help.into(),
            label_names: None,
        }
    }

    /// These options, its samples carrying the labels `label_names`.
    #[must_use]
    pub fn label_names(mut self, label_names: Vec<String>) -> Self {
        self.label_names = Some(label_names);
        self
    }
}

/// The two types an application's family is of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum FamilyType {
    Counter,
    Gauge,
}

impl FamilyType {
    // as `# TYPE` writes it
    pub(super) const fn name(self) -> &'static str {
        match self {
            Self::Counter => "counter",
            Self::Gauge => "gauge",
        }
    }
}

#[derive(Debug)]
struct Declared {
    name: String,
    help: String,
    label_names: Vec<String>,
    family_type: FamilyType,
}

/// A family an application declared on its registry, by
/// [`MetricsRegistry::declare_gauge`](crate::MetricsRegistry::declare_gauge) or
/// [`MetricsRegistry::declare_counter`](crate::MetricsRegistry::declare_counter), under which it
/// hands its samples to that registry's exposition.
#[derive(Clone)]
pub struct MetricFamily {
    declared: Arc<Declared>,
}

impl fmt::Debug for MetricFamily {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("MetricFamily")
            .field("name", &self.declared.name)
            .finish_non_exhaustive()
    }
}

impl MetricFamily {
    /// Its name, as it was declared.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.declared.name
    }

    pub(super) fn head(&self) -> FamilyHead<'_> {
        FamilyHead {
            name: &self.declared.name,
            help: &self.declared.help,
            kind: self.declared.family_type.name(),
        }
    }

    pub(super) fn is_counter(&self) -> bool {
        self.declared.family_type == FamilyType::Counter
    }

    pub(super) fn label_names(&self) -> &[String] {
        &self.declared.label_names
    }
}

/// The families of one registry's application.
pub(super) trait MetricFamilies {
    /// Declares `name` a family of `described`, or a [`ProgrammerError`] that ends with 7.8's reason.
    fn declare(
        &self,
        name: &str,
        described: (FamilyType, &MetricFamilyOptions),
    ) -> Result<MetricFamily, ProgrammerError>;

    /// Whether it declared `family`, another registry's of the same name being none of its own.
    fn declared(&self, family: &MetricFamily) -> bool;
}

/// The families declared, each by the name `OpenMetrics` gives it.
#[derive(Debug, Default)]
pub(super) struct DeclaredFamilies {
    held: Mutex<HashMap<String, MetricFamily>>,
}

impl MetricFamilies for DeclaredFamilies {
    fn declare(
        &self,
        name: &str,
        (family_type, options): (FamilyType, &MetricFamilyOptions),
    ) -> Result<MetricFamily, ProgrammerError> {
        let mut held = self.held.lock().unwrap_or_else(PoisonError::into_inner);
        let declared = Declared {
            name: name.to_owned(),
            help: options.help.clone(),
            label_names: options.label_names.clone().unwrap_or_default(),
            family_type,
        };

        if let Some(reason) = reason_against(&declared, &held) {
            return Err(ProgrammerError::new(format!(
                "the metrics registry is given the {} {}, its labels {}: {reason}",
                family_type.name(),
                serde_json::to_string(name).unwrap_or_default(),
                serde_json::to_string(&declared.label_names).unwrap_or_default(),
            )));
        }

        let family = MetricFamily {
            declared: Arc::new(declared),
        };

        held.insert(stem_of(name).to_owned(), family.clone());
        drop(held);

        Ok(family)
    }

    fn declared(&self, family: &MetricFamily) -> bool {
        self.held
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(stem_of(family.name()))
            .is_some_and(|held| Arc::ptr_eq(&held.declared, &family.declared))
    }
}

// the suffix OpenMetrics gives a counter's total
const COUNTER_SUFFIX: &str = "_total";

// the suffixes OpenMetrics gives the series of a counter, a histogram and a summary
const OTHER_TYPES_SUFFIXES: [&str; 5] = [COUNTER_SUFFIX, "_sum", "_count", "_bucket", "_created"];

// the names that are Bead's own, and those Prometheus writes for each target it scrapes
const KEPT_PREFIXES: [&str; 3] = ["bead_", "rpc_", "scrape_"];
const KEPT_NAME: &str = "up";

// the labels a histogram's buckets and a summary's quantiles are told apart by
const KEPT_LABELS: [&str; 2] = ["le", "quantile"];

// the name OpenMetrics gives a family: a counter's without its _total
fn stem_of(name: &str) -> &str {
    name.strip_suffix(COUNTER_SUFFIX).unwrap_or(name)
}

fn is_word(name: &str) -> bool {
    !name.starts_with(|first: char| first.is_ascii_digit())
        && !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

fn is_label_name(name: &str) -> bool {
    is_word(name) && !name.starts_with("__") && !KEPT_LABELS.contains(&name)
}

fn has_suffix_of_another_type(family: &Declared) -> bool {
    match family.family_type {
        FamilyType::Counter => !family.name.ends_with(COUNTER_SUFFIX),
        FamilyType::Gauge => OTHER_TYPES_SUFFIXES
            .iter()
            .any(|suffix| family.name.ends_with(suffix)),
    }
}

// the reason a declaration is refused, the first of 7.8's that applies; none for one that holds
fn reason_against(family: &Declared, held: &HashMap<String, MetricFamily>) -> Option<&'static str> {
    let name = family.name.as_str();

    if !is_word(name) || name.starts_with('_') {
        return Some("not a family name");
    }

    if name == KEPT_NAME || KEPT_PREFIXES.iter().any(|prefix| name.starts_with(prefix)) {
        return Some("a name kept");
    }

    if has_suffix_of_another_type(family) {
        return Some("a suffix of another type");
    }

    if held.contains_key(stem_of(name)) {
        return Some("a name held");
    }

    if family.help.trim_matches(['\t', ' ']).is_empty() {
        return Some("no help");
    }

    if !family.label_names.iter().all(|label| is_label_name(label)) {
        return Some("not a label name");
    }

    let distinct = family.label_names.iter().collect::<HashSet<_>>();

    (distinct.len() != family.label_names.len()).then_some("a label named twice")
}
