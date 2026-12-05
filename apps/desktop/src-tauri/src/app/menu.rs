use super::state::AppState;
use quire_engine::materials::image_urls_of_record;
use quire_engine::materials::model::CorpusImportResult;
use quire_engine::{EngineError, EngineResult};
use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::window::{Effect, EffectState, EffectsBuilder};
use tauri::{App, Manager};

pub async fn run_import_corpus(state: &AppState) -> EngineResult<CorpusImportResult> {
    let dir = state.corpus_dir.as_ref().ok_or_else(|| {
        EngineError::not_found(
            "No evaluation corpus next to this build (expected <repo>/eval/corpus).",
        )
    })?;
    let res = state.store.import_snapshots(dir).await?;
    state.publisher.library_changed();
    if let Ok(all) = state.store.list() {
        let mut urls = Vec::new();
        for item in all {
            if let Ok(Some(rec)) = state.store.get(&item.id) {
                urls.extend(image_urls_of_record(&rec));
            }
        }
        if !urls.is_empty() {
            let cache = state.images.clone();
            tauri::async_runtime::spawn(async move {
                let _ = cache.prefetch(urls, 2).await;
            });
        }
    }
    Ok(res)
}

pub fn configure_window_and_menu(app: &App, has_corpus: bool) -> tauri::Result<()> {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_effects(
            EffectsBuilder::new()
                .effect(Effect::UnderWindowBackground)
                .state(EffectState::Active)
                .build(),
        );
    }

    let app_menu = SubmenuBuilder::new(app, "Quire")
        .about(None)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .close_window()
        .build()?;

    let menu = if has_corpus {
        let import_item = MenuItemBuilder::with_id("import_corpus", "Import Evaluation Corpus")
            .accelerator("CmdOrCtrl+Shift+I")
            .build(app)?;
        let dev_menu = SubmenuBuilder::new(app, "Developer")
            .item(&import_item)
            .build()?;
        MenuBuilder::new(app)
            .items(&[&app_menu, &edit_menu, &window_menu, &dev_menu])
            .build()?
    } else {
        MenuBuilder::new(app)
            .items(&[&app_menu, &edit_menu, &window_menu])
            .build()?
    };
    app.set_menu(menu)?;

    app.on_menu_event(|app_handle, event| {
        if event.id() == "import_corpus" {
            let h = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                let st = h.state::<AppState>();
                let _ = run_import_corpus(&st).await;
            });
        }
    });

    Ok(())
}
