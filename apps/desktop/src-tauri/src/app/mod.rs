pub mod events;
pub mod menu;
pub mod single_instance;
pub mod state;

pub use menu::{configure_window_and_menu, run_import_corpus};
pub use single_instance::{InstanceLockOutcome, SingleInstanceGuard};
pub use state::{
    bind_single_instance_listener, build_update_service, focus_main_window, AppState,
    NewerSchemaCore, PreopenedCore, StartupOutcome,
};
