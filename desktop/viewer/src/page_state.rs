//! what a window's page has told the app through `swoop_page_state`: whether it
//! holds sessions as tabs, and how many sessions closing the window would end.
//! it lasts until the page loads another document, so a page that never says
//! anything (one older than the command, or any page but swoop's) is treated
//! as before: its window closes at once, and a link reloads it.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use tauri::{State, WebviewWindow};

// the page asks the person, then reports `live: 0` and closes the window, or
// reports again to cancel (web/lib/swoop/viewerWindow.ts)
pub const CLOSE_REQUEST_EVENT_SCRIPT: &str =
  "window.dispatchEvent(new Event('owlette:close-request'))";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PageState {
  tabs: bool,
  live: u32,
  // the question is out: a second close request is the person insisting, or a
  // page that cannot answer, and closes the window
  asked: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CloseStep {
  Ask,
  End,
}

// keyed by window label
#[derive(Default)]
pub struct PageStates(Mutex<HashMap<String, PageState>>);

impl PageStates {
  fn report(&self, label: &str, tabs: bool, live: u32) {
    self.lock().insert(
      label.to_owned(),
      PageState {
        tabs,
        live,
        asked: false,
      },
    );
  }

  pub fn forget(&self, label: &str) {
    self.lock().remove(label);
  }

  pub fn takes_tabs(&self, label: &str) -> bool {
    self.lock().get(label).is_some_and(|state| state.tabs)
  }

  // the step for an os close request on this window, with the question marked
  // as out when it asks
  pub fn close_requested(&self, label: &str) -> CloseStep {
    let mut states = self.lock();
    let Some(state) = states.get_mut(label) else {
      return CloseStep::End;
    };
    let step = close_step(Some(&*state));
    if step == CloseStep::Ask {
      state.asked = true;
    }
    step
  }

  fn lock(&self) -> MutexGuard<'_, HashMap<String, PageState>> {
    self.0.lock().unwrap_or_else(PoisonError::into_inner)
  }
}

// no timer on the question: a page too busy to answer in time would lose it
// exactly when it holds the most sessions
fn close_step(state: Option<&PageState>) -> CloseStep {
  match state {
    Some(state) if state.live > 0 && !state.asked => CloseStep::Ask,
    _ => CloseStep::End,
  }
}

// `page` is a session path `label_for` has held to [A-Za-z0-9_./-]; it still
// goes in as a json string, never spliced into the script as it is
pub fn open_session_script(page: &str) -> String {
  format!(
    "window.dispatchEvent(new CustomEvent('owlette:open-session',{{detail:{}}}))",
    serde_json::Value::from(page)
  )
}

#[tauri::command]
pub fn swoop_page_state(
  window: WebviewWindow,
  states: State<'_, PageStates>,
  tabs: bool,
  live: u32,
) {
  states.report(window.label(), tabs, live);
}

#[cfg(test)]
mod tests {
  use super::*;

  fn state(live: u32, asked: bool) -> PageState {
    PageState {
      tabs: true,
      live,
      asked,
    }
  }

  #[test]
  fn a_close_asks_only_while_sessions_are_live_and_no_question_is_out() {
    assert_eq!(close_step(None), CloseStep::End);
    assert_eq!(close_step(Some(&state(0, false))), CloseStep::End);
    assert_eq!(close_step(Some(&state(2, false))), CloseStep::Ask);
    assert_eq!(close_step(Some(&state(2, true))), CloseStep::End);
  }

  #[test]
  fn a_second_close_request_while_the_question_is_out_ends() {
    let states = PageStates::default();
    assert_eq!(states.close_requested("main"), CloseStep::End);
    states.report("main", true, 2);
    assert_eq!(states.close_requested("main"), CloseStep::Ask);
    assert_eq!(states.close_requested("main"), CloseStep::End);
  }

  #[test]
  fn a_report_clears_the_question() {
    let states = PageStates::default();
    states.report("main", true, 2);
    assert_eq!(states.close_requested("main"), CloseStep::Ask);
    // the person canceled: the page reports its real state again
    states.report("main", true, 2);
    assert_eq!(states.lock()["main"], state(2, false));
    assert_eq!(states.close_requested("main"), CloseStep::Ask);
    // the person chose to leave
    states.report("main", true, 0);
    assert_eq!(states.close_requested("main"), CloseStep::End);
  }

  #[test]
  fn each_window_keeps_its_own_state_until_forgotten() {
    let states = PageStates::default();
    states.report("main", true, 1);
    states.report("swoop-a/b", false, 1);
    assert!(states.takes_tabs("main"));
    assert!(!states.takes_tabs("swoop-a/b"));
    assert!(!states.takes_tabs("swoop-c/d"));
    states.forget("main");
    assert!(!states.takes_tabs("main"));
    assert_eq!(states.close_requested("main"), CloseStep::End);
    assert_eq!(states.close_requested("swoop-a/b"), CloseStep::Ask);
  }

  #[test]
  fn the_event_scripts_are_the_ones_the_page_listens_for() {
    assert_eq!(
      CLOSE_REQUEST_EVENT_SCRIPT,
      "window.dispatchEvent(new Event('owlette:close-request'))"
    );
    assert_eq!(
      open_session_script("/swoop/default_site/TEC-B4A.local"),
      r#"window.dispatchEvent(new CustomEvent('owlette:open-session',{detail:"/swoop/default_site/TEC-B4A.local"}))"#
    );
    // a quote or a backslash could never close the string early
    assert_eq!(
      open_session_script(r#"/swoop/a/b"),alert(1),("\"#),
      r#"window.dispatchEvent(new CustomEvent('owlette:open-session',{detail:"/swoop/a/b\"),alert(1),(\"\\"}))"#
    );
  }
}
