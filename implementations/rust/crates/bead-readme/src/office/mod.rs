//! The cookbook's Office service. Its messages supply the fields the recipe uses.

#[allow(
    clippy::all,
    clippy::pedantic,
    clippy::nursery,
    clippy::restriction,
    missing_docs,
    unnameable_types,
    unreachable_pub,
    unused_qualifications,
    reason = "Buffa's generated code answers to Buffa's lints"
)]
pub mod messages {
    //! The messages of the Office service.
    include!(concat!(env!("OUT_DIR"), "/office_messages.rs"));
}

pub mod services {
    //! The generated Office service's public types.

    pub mod office {
        //! The package office.

        #[rustfmt::skip]
        #[allow(
            dead_code,
            deprecated,
            clippy::allow_attributes,
            unreachable_pub,
            clippy::struct_field_names,
            clippy::type_complexity,
            reason = "the fixture compiles beadc's output with its generated signatures"
        )]
        pub mod v1 {
            //! The package office.v1.
            include!("office.v1.rs");
        }
    }
}

#[rustfmt::skip]
#[allow(
    dead_code,
    unreachable_pub,
    clippy::allow_attributes,
    reason = "beadc generates the transport's served procedures"
)]
pub mod bead_served {
    //! The procedures the office's transport serves.
    include!("bead_served.rs");
}

#[rustfmt::skip]
#[allow(
    clippy::allow_attributes,
    dead_code,
    deprecated,
    unreachable_pub,
    clippy::struct_field_names,
    clippy::type_complexity,
    reason = "beadc generates the wiring's complete application interface"
)]
pub mod bead_wiring {
    //! The server-only wiring of the office service.
    include!("bead_wiring.rs");
}
