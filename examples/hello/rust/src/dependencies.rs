//! What the resolvers are given.

use std::collections::{BTreeSet, VecDeque};
use std::sync::{Mutex, MutexGuard, PoisonError};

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

/// What `mutex` holds, a panic of another holder aside.
pub(crate) fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
