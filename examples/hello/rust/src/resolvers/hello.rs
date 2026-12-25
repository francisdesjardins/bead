//! Hello's resolvers, a file a procedure, and its server's options.

mod count_down;
mod say_hello;

use std::sync::Arc;

use bead::{AdmissionHook, resolver_of};

use crate::dependencies::Dependencies;
use crate::generated::services::hello::v1::{
    HelloAdmissions, HelloOutbound, HelloResolvers, HelloServerOptions,
};
use crate::run::locked;

/// What each resolver of this service is given.
#[derive(Debug, Clone)]
pub(crate) struct Given {
    /// The application's.
    pub dependencies: Arc<Dependencies>,
    /// What the service sends.
    pub hello: HelloOutbound,
}

/// The options of Hello's server: its hook admits to `countDown` a connection `sayHello` greeted.
pub(crate) fn server_options(dependencies: &Arc<Dependencies>) -> HelloServerOptions {
    let dependencies = Arc::clone(dependencies);

    HelloServerOptions::new(HelloAdmissions {
        greeted: AdmissionHook {
            admits: Arc::new(move |request| {
                locked(&dependencies.greeted).contains(&request.connection_handle)
            }),
            detail: Some("say hello first".to_owned()),
        },
    })
}

/// The resolvers of Hello, over what it sends.
pub(crate) fn resolvers(dependencies: &Arc<Dependencies>, hello: &HelloOutbound) -> HelloResolvers {
    let given = Given {
        dependencies: Arc::clone(dependencies),
        hello: hello.clone(),
    };

    HelloResolvers {
        say_hello: resolver_of(&given, say_hello::answer),
        count_down: resolver_of(&given, count_down::answer),
    }
}
