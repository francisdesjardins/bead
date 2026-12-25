//! What the resolvers are given: the server's made in `serving`, the client's in `calling`.

use std::collections::{BTreeSet, VecDeque};
use std::sync::Mutex;

use bead::ConnectionHandle;

/// What the resolvers are given.
#[derive(Debug, Default)]
pub(crate) struct Dependencies {
    /// The connections `sayHello` greeted, each until it closes.
    pub greeted: Mutex<BTreeSet<ConnectionHandle>>,
}

/// What the commands' resolvers are given.
#[derive(Debug)]
pub(crate) struct CommandDependencies {
    /// The names `askName` answers, one each time it is asked; none left, an empty one.
    pub names: Mutex<VecDeque<String>>,
}
