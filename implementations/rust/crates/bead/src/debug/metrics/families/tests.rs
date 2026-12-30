//! How a family an application declares is refused, in a sentence of the Rust side's own.
//! `spec/metrics.json` holds each reason, and the order they are asked in.

use crate::{
    MetricFamilyOptions, MetricReading, MetricSample, MetricsRegistry, MetricsRegistryOptions,
};

fn registry() -> MetricsRegistry {
    MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry")
}

// debugging 7.8
#[test]
fn refuses_a_family_as_it_is_declared_in_a_sentence_that_names_it_its_labels_and_its_reason_declaring_nothing()
 {
    let registry = registry();
    let lost = registry
        .declare_counter(
            "app_\"lost\"",
            &MetricFamilyOptions::new("What was lost.").label_names(vec!["queue".to_owned()]),
        )
        .expect_err("refused");
    let labelled = registry
        .declare_gauge(
            "app_waiting",
            &MetricFamilyOptions::new("What waits.").label_names(vec!["le".to_owned()]),
        )
        .expect_err("refused");

    assert_eq!(
        lost.message(),
        "the metrics registry is given the counter \"app_\\\"lost\\\"\", its labels [\"queue\"]: not a family name"
    );
    assert_eq!(
        labelled.message(),
        "the metrics registry is given the gauge \"app_waiting\", its labels [\"le\"]: not a label name"
    );

    let waiting = registry
        .declare_gauge("app_waiting", &MetricFamilyOptions::new("What waits."))
        .expect("declared");
    let written = registry
        .exposition_with(&[MetricReading::new(&waiting, [MetricSample::new(1.0)])])
        .expect("written");

    assert!(
        written
            .text
            .contains("# HELP app_waiting What waits.\n# TYPE app_waiting gauge\napp_waiting 1\n")
    );
}

#[test]
fn keeps_the_labels_a_family_was_declared_with_whatever_becomes_of_the_list_it_was_given() {
    let registry = registry();
    let mut options = MetricFamilyOptions::new("What waits.").label_names(vec!["queue".to_owned()]);
    let waiting = registry
        .declare_gauge("app_waiting", &options)
        .expect("declared");

    options.label_names = Some(vec!["queue".to_owned(), "at".to_owned()]);

    let sample = MetricSample::new(1.0).label("queue", "a");
    let written = registry
        .exposition_with(&[MetricReading::new(&waiting, [sample])])
        .expect("written");

    assert!(written.text.contains("app_waiting{queue=\"a\"} 1\n"));
}
