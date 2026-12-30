//! What an exposition does with the samples an application hands it, past what `spec/metrics.json`
//! plays on every side.

use crate::{
    MetricFamilyOptions, MetricReading, MetricSample, MetricsRegistry, MetricsRegistryOptions,
};

fn registry() -> MetricsRegistry {
    MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry")
}

// debugging 7.9
#[test]
fn keeps_nothing_of_the_samples_handed_to_an_exposition() {
    let registry = registry();
    let reachable = registry
        .declare_gauge(
            "sector_reachable",
            &MetricFamilyOptions::new("Whether the sector answers.")
                .label_names(vec!["sector".to_owned()]),
        )
        .expect("declared");
    let lines_of = |sectors: &[&str]| -> Vec<String> {
        let samples = sectors
            .iter()
            .map(|&sector| MetricSample::new(1.0).label("sector", sector));

        registry
            .exposition_with(&[MetricReading::new(&reachable, samples)])
            .expect("written")
            .text
            .lines()
            .filter(|line| line.starts_with("sector_reachable{"))
            .map(str::to_owned)
            .collect()
    };

    assert_eq!(
        lines_of(&["north", "south"]),
        [
            "sector_reachable{sector=\"north\"} 1",
            "sector_reachable{sector=\"south\"} 1"
        ]
    );
    assert_eq!(
        lines_of(&["south"]),
        ["sector_reachable{sector=\"south\"} 1"]
    );
    assert_eq!(registry.exposition().text, "");
}

// debugging 7.9
#[test]
fn writes_every_series_of_a_family_whatever_ceiling_its_registry_has_on_procedures() {
    let registry = MetricsRegistry::new(&MetricsRegistryOptions {
        maximum_procedures: Some(1),
    })
    .expect("a registry");
    let alarm = registry
        .declare_gauge(
            "sector_alarm",
            &MetricFamilyOptions::new("An alarm.").label_names(vec!["id".to_owned()]),
        )
        .expect("declared");
    let samples = (0..1_026).map(|id: u32| MetricSample::new(1.0).label("id", id.to_string()));
    let text = registry
        .exposition_with(&[MetricReading::new(&alarm, samples)])
        .expect("written")
        .text;

    assert_eq!(
        text.lines()
            .filter(|line| line.starts_with("sector_alarm{"))
            .count(),
        1_026
    );
    assert!(text.contains("bead_exposition_samples_left_out{family=\"sector_alarm\"} 0\n"));
}

// debugging 12.8
#[test]
fn refuses_a_reading_of_a_family_another_registry_declared_naming_it() {
    let options = MetricFamilyOptions::new("What waits.");
    let held = registry();
    let elsewhere = registry()
        .declare_gauge("app_waiting", &options)
        .expect("declared");

    held.declare_gauge("app_waiting", &options)
        .expect("declared");

    let refusal = held
        .exposition_with(&[MetricReading::new(&elsewhere, [MetricSample::new(1.0)])])
        .expect_err("refused");

    assert_eq!(
        refusal.message(),
        "the metrics registry is handed samples of \"app_waiting\", a family it did not declare"
    );
}

// debugging 12.9: the maps of the other sides hold a label once, where a sample here is built of any
#[test]
fn leaves_out_a_sample_given_one_label_twice() {
    let registry = registry();
    let waiting = registry
        .declare_gauge(
            "app_waiting",
            &MetricFamilyOptions::new("What waits.")
                .label_names(vec!["queue".to_owned(), "at".to_owned()]),
        )
        .expect("declared");
    let sample = |value: f64, queue: &str, second: &str| {
        MetricSample::new(value)
            .label("queue", queue)
            .label(second, "b")
    };
    let text = registry
        .exposition_with(&[MetricReading::new(
            &waiting,
            [
                sample(1.0, "a", "queue"),
                sample(2.0, "a", "at"),
                sample(3.0, "c", "at").label("queue", "d"),
                // the second's series, its labels the other way round
                MetricSample::new(4.0).label("at", "b").label("queue", "a"),
            ],
        )])
        .expect("written")
        .text;

    assert_eq!(
        text.lines()
            .filter(|line| !line.starts_with('#'))
            .collect::<Vec<_>>(),
        [
            "app_waiting{queue=\"a\",at=\"b\"} 2",
            "bead_exposition_samples_left_out{family=\"app_waiting\"} 3",
        ]
    );
}
