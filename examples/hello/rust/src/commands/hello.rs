//! Hello's commands' resolvers, a file a command.

mod ask_name;

use std::sync::Arc;

use bead::resolver_of;

use crate::dependencies::CommandDependencies;
use crate::generated::services::hello::v1::{HelloClient, HelloCommandResolvers};

/// What each resolver of this service's commands is given.
#[expect(dead_code, reason = "askName calls nothing of its client")]
#[derive(Debug, Clone)]
pub(crate) struct Given {
    /// The application's.
    pub dependencies: Arc<CommandDependencies>,
    /// The client that answers.
    pub hello: HelloClient,
}

/// The resolvers of Hello's commands, over its client.
pub(crate) fn commands(
    dependencies: &Arc<CommandDependencies>,
    hello: &HelloClient,
) -> HelloCommandResolvers {
    let given = Given {
        dependencies: Arc::clone(dependencies),
        hello: hello.clone(),
    };

    HelloCommandResolvers {
        ask_name: resolver_of(&given, ask_name::answer),
    }
}
