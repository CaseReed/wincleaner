//! Cooperative cancellation belongs to one client-generated operation id.
//! A late cancel request cannot affect the next scan or cleanup.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub const CANCELLED: &str = "operation-cancelled";

#[derive(Clone, Default)]
pub struct Cancellation(Arc<AtomicBool>);

impl Cancellation {
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    pub(crate) fn cancel(&self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

struct Active {
    id: String,
    cancellation: Cancellation,
}

#[derive(Clone, Default)]
pub struct Operations(Arc<Mutex<Option<Active>>>);

/// Registration outlives spawn_blocking, including its queueing time. Drop
/// clears it on success, failure, or panic without requiring the operation
/// permit that the worker holds for the duration of its work.
pub struct Operation {
    operations: Operations,
    pub cancellation: Cancellation,
}

impl Operations {
    pub fn start(&self, id: String) -> Result<Operation, String> {
        if id.is_empty()
            || id.len() > 128
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err("invalid-operation-id".to_string());
        }
        let mut active = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if active.is_some() {
            return Err(crate::commands::OPERATION_IN_PROGRESS.to_string());
        }
        let cancellation = Cancellation::default();
        *active = Some(Active {
            id,
            cancellation: cancellation.clone(),
        });
        Ok(Operation {
            operations: self.clone(),
            cancellation,
        })
    }

    pub fn cancel(&self, id: &str) -> bool {
        let active = self.0.lock().unwrap_or_else(|e| e.into_inner());
        match active.as_ref().filter(|active| active.id == id) {
            Some(active) => {
                active.cancellation.cancel();
                true
            }
            None => false,
        }
    }
}

impl Drop for Operation {
    fn drop(&mut self) {
        let mut active = self.operations.0.lock().unwrap_or_else(|e| e.into_inner());
        if active
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(&active.cancellation.0, &self.cancellation.0))
        {
            *active = None;
        }
    }
}

/// Intentionally does not acquire the scan/clean operation permit: the worker
/// being stopped already holds it. This command never waits for disk or shell.
#[tauri::command]
pub fn cancel_operation(
    state: tauri::State<'_, crate::commands::SandboxState>,
    operation_id: String,
) -> bool {
    state.cancellations.cancel(&operation_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_late_cancel_does_not_stop_the_next_operation() {
        let operations = Operations::default();
        let first = operations.start("first-operation".into()).unwrap();
        assert!(operations.cancel("first-operation"));
        assert!(first.cancellation.is_cancelled());
        drop(first);
        let next = operations.start("next-operation".into()).unwrap();
        assert!(!operations.cancel("first-operation"));
        assert!(!next.cancellation.is_cancelled());
    }

    #[test]
    fn cancellation_is_visible_even_before_the_worker_has_started() {
        let operations = Operations::default();
        let operation = operations.start("queued-operation".into()).unwrap();
        let worker_token = operation.cancellation.clone();
        assert!(operations.cancel("queued-operation"));
        assert!(worker_token.is_cancelled());
        assert!(operations.start("conflicting-operation".into()).is_err());
        drop(operation);
        assert!(operations.start("after-completion".into()).is_ok());
    }

    #[test]
    fn invalid_ids_do_not_register_work() {
        let operations = Operations::default();
        for id in ["".to_string(), "x".repeat(129), "../../path".into()] {
            assert!(operations.start(id).is_err());
        }
        assert!(operations.start("valid-123".into()).is_ok());
    }
}
