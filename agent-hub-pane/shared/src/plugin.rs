use cap_std::{ambient_authority, fs::Dir};
use pi_shared_hub::{move_guard, registry_dir, scope_name, text, Snapshot, View};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};
use zellij_tile::prelude::*;
use zellij_utils::input::layout::PercentOrFixed;

#[derive(Default)]
struct SharedHub {
    allowed: bool,
    denied: bool,
    plugin_id: u32,
    client_id: u16,
    owner_client: u16,
    clients: usize,
    tabs: Vec<TabInfo>,
    owner_tab: Option<usize>,
    owner_name: String,
    pending: Option<usize>,
    pending_since: Option<Instant>,
    move_ready: bool,
    scopes: BTreeMap<String, String>,
    views: BTreeMap<usize, View>,
    registry: Option<Dir>,
    registry_path: String,
    cache: Snapshot,
    scans: u64,
    reads: u64,
    interval: f64,
    refresh_due: Option<Instant>,
    diagnostics: bool,
    failure: Option<String>,
}
register_plugin!(SharedHub);

impl SharedHub {
    fn scan(&mut self) -> bool {
        if !self.allowed
            || self.clients != 1
            || self.client_id != self.owner_client
            || get_focused_pane_info().is_err()
        {
            return false;
        }
        if self.registry.is_none() {
            match Dir::open_ambient_dir("/host", ambient_authority())
                .and_then(|root| registry_dir(root, &self.registry_path))
            {
                Ok(dir) => self.registry = Some(dir),
                Err(error) => {
                    self.failure = Some(format!("Registry unavailable: {:?}", error.kind()));
                    return true;
                }
            }
        }
        let Some(dir) = self.registry.as_ref() else {
            self.failure = Some("Registry unavailable".into());
            return true;
        };
        self.scans += 1;
        match Snapshot::scan(dir) {
            Ok(next) => {
                self.reads += next.reads as u64;
                if self.diagnostics {
                    eprintln!(
                        "SHARED_SCAN client={} sequence={} records={}",
                        self.client_id, self.scans, next.reads
                    );
                }
                let changed = self.cache != next;
                self.cache = next;
                changed || self.diagnostics
            }
            Err(_) => {
                self.cache = Snapshot::default();
                self.failure = Some("Registry read failed".into());
                true
            }
        }
    }
    fn arm_timer(&mut self) {
        if self.allowed
            && self.clients == 1
            && self.client_id == self.owner_client
            && self.refresh_due.is_none()
        {
            self.refresh_due = Some(Instant::now() + Duration::from_secs_f64(self.interval));
            set_timeout(self.interval);
        }
    }
    fn follow(&mut self) -> bool {
        if !self.allowed
            || self.clients != 1
            || self.client_id != self.owner_client
            || self.failure.is_some()
            || self.pending.is_some()
        {
            return false;
        }
        let active: Vec<_> = self.tabs.iter().filter(|t| t.active).collect();
        if active.len() != 1 || self.owner_tab.is_none() {
            return false;
        }
        let target = active[0];
        if self.owner_tab == Some(target.tab_id) || !self.scopes.contains_key(&target.name) {
            return false;
        }
        if get_focused_pane_info().ok().map(|(tab, _)| tab) != Some(target.tab_id) {
            return false;
        }
        // 0.44.1 mixes IDs/positions and can drop a pane if placement fails.
        if let Err(reason) = move_guard(
            target.tab_id,
            target.position,
            target.viewport_rows,
            target.viewport_columns,
            target.selectable_floating_panes_count,
        ) {
            self.failure = Some(reason.into());
            return true;
        }
        self.pending = Some(target.tab_id);
        self.pending_since = Some(Instant::now());
        self.move_ready = true;
        // Publish a data-free frame before moving, never the previous scope's rows.
        set_timeout(0.025);
        true
    }
    fn scope(&self) -> Option<&str> {
        self.scopes.get(&self.owner_name).map(String::as_str)
    }
}

impl ZellijPlugin for SharedHub {
    fn load(&mut self, config: BTreeMap<String, String>) {
        let ids = get_plugin_ids();
        self.plugin_id = ids.plugin_id;
        self.client_id = ids.client_id;
        self.owner_client = config
            .get("owner_client")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        // Zellij may retain a CLI-client WASM copy. It must never become a reader
        // or controller merely because the session has one interactive client.
        if self.owner_client == 0 || self.client_id != self.owner_client {
            self.failure = Some("View belongs to configured owner client".into());
            return;
        }
        self.registry_path = config
            .get("registry")
            .cloned()
            .unwrap_or_else(|| "agents".into());
        self.interval = config
            .get("interval")
            .map_or(2.0, |s| s.parse().unwrap_or(f64::NAN));
        self.diagnostics = config.get("diagnostics").map(String::as_str) == Some("true");
        if config.get("scopes").is_some_and(|s| s.len() > 64 * 1024)
            || self.registry_path.len() > 4096
        {
            self.failure = Some("Configuration exceeds bounds".into());
            return;
        }
        self.scopes = config
            .get("scopes")
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        if !self.interval.is_finite()
            || !(0.25..=3600.0).contains(&self.interval)
            || self.scopes.is_empty()
            || self.scopes.len() > 128
            || self.scopes.iter().any(|(tab, scope)| {
                tab.is_empty()
                    || tab.len() > 256
                    || tab.chars().any(char::is_control)
                    || !scope_name(scope)
            })
        {
            self.failure = Some("Invalid explicit scopes/interval configuration".into());
            return;
        }
        subscribe(&[
            EventType::PermissionRequestResult,
            EventType::SessionUpdate,
            EventType::Timer,
            EventType::Key,
        ]);
        // No RunCommands/network/plugin-messaging/full-HD/configuration requests.
        // ChangeApplicationState itself is broad; code uses only its own pane.
        request_permission(&[
            PermissionType::ReadApplicationState,
            PermissionType::ChangeApplicationState,
        ]);
    }
    fn update(&mut self, event: Event) -> bool {
        if self.owner_client == 0 || self.client_id != self.owner_client {
            return false;
        }
        if let Event::PermissionRequestResult(status) = event {
            self.allowed = status == PermissionStatus::Granted;
            self.denied = !self.allowed;
            if !self.allowed {
                self.registry = None;
                self.cache = Snapshot::default();
                unsubscribe(&[EventType::SessionUpdate, EventType::Timer, EventType::Key]);
            }
            self.arm_timer();
            return true;
        }
        if !self.allowed {
            return false;
        }
        match event {
            Event::SessionUpdate(sessions, _) => {
                // Use only this session. Tab/pane membership here is one snapshot,
                // avoiding a stale position-to-ID join across separate event types.
                let mut own = sessions.into_iter().filter(|s| s.is_current_session);
                let Some(session) = own.next() else {
                    self.clients = 0;
                    return true;
                };
                if own.next().is_some() {
                    self.clients = 0;
                    return true;
                }
                let changed_clients = self.clients != session.connected_clients;
                self.clients = session.connected_clients;
                let locations: Vec<_> = session
                    .panes
                    .panes
                    .iter()
                    .filter_map(|(position, panes)| {
                        if panes.iter().any(|p| p.is_plugin && p.id == self.plugin_id) {
                            session
                                .tabs
                                .iter()
                                .find(|t| t.position == *position)
                                .map(|t| (t.tab_id, t.name.clone()))
                        } else {
                            None
                        }
                    })
                    .collect();
                let old_tab = self.owner_tab;
                let old_name = self.owner_name.clone();
                if locations.len() == 1 {
                    self.owner_tab = Some(locations[0].0);
                    self.owner_name = locations[0].1.clone();
                } else {
                    self.owner_tab = None;
                    self.owner_name.clear();
                }
                if self.pending == self.owner_tab {
                    self.pending = None;
                    self.pending_since = None;
                    self.move_ready = false;
                }
                if session.tabs.len() > 128 {
                    self.failure = Some("Too many tabs".into());
                    return true;
                }
                self.tabs = session.tabs;
                self.views
                    .retain(|id, _| self.tabs.iter().any(|t| t.tab_id == *id));
                let refreshed = if self.scans == 0 && self.clients == 1 {
                    self.scan()
                } else {
                    false
                };
                self.arm_timer();
                let following = self.follow();
                changed_clients
                    || old_tab != self.owner_tab
                    || old_name != self.owner_name
                    || refreshed
                    || following
            }
            Event::Timer(_) => {
                let mut changed = false;
                if self.move_ready {
                    self.move_ready = false;
                    if let Some(target) = self.pending {
                        if self.clients == 1
                            && self.client_id == self.owner_client
                            && self.failure.is_none()
                        {
                            if get_focused_pane_info().ok().map(|(tab, _)| tab) != Some(target) {
                                self.pending = None;
                                self.pending_since = None;
                                return true;
                            }
                            let own = get_pane_info(PaneId::Plugin(self.plugin_id));
                            if let Some(pane) = own.filter(|p| p.is_floating && !p.is_suppressed) {
                                // Restate ONLY our own geometry. Native manual placement marks
                                // this floating layout dirty; otherwise extract_pane auto-repacks
                                // unrelated agent floats on departure. Never write agent geometry.
                                change_floating_panes_coordinates(vec![(
                                    PaneId::Plugin(self.plugin_id),
                                    FloatingPaneCoordinates {
                                        x: Some(PercentOrFixed::Fixed(pane.pane_x)),
                                        y: Some(PercentOrFixed::Fixed(pane.pane_y)),
                                        width: Some(PercentOrFixed::Fixed(pane.pane_columns)),
                                        height: Some(PercentOrFixed::Fixed(pane.pane_rows)),
                                        pinned: None,
                                        borderless: None,
                                    },
                                )]);
                                if break_panes_to_tab_with_index(
                                    &[PaneId::Plugin(self.plugin_id)],
                                    target,
                                    false,
                                )
                                .is_none()
                                {
                                    self.failure = Some("Move refused; reload explicitly".into());
                                } else {
                                    set_timeout(5.0);
                                }
                            } else {
                                self.failure = Some("Shared view must remain floating".into());
                            }
                        }
                    }
                    changed = true;
                }
                if self
                    .pending_since
                    .is_some_and(|since| since.elapsed() >= Duration::from_secs(5))
                {
                    self.failure = Some("Move receipt missing; reload explicitly".into());
                    changed = true;
                }
                if self.refresh_due.is_some_and(|due| Instant::now() >= due) {
                    self.refresh_due = None;
                    if self.failure.is_none() {
                        changed |= self.scan();
                    }
                    self.arm_timer();
                }
                changed
            }
            Event::Key(key)
                if key.has_no_modifiers()
                    && self.clients == 1
                    && self.client_id == self.owner_client
                    && self.pending.is_none() =>
            {
                if key.bare_key == BareKey::Char('q') {
                    close_self();
                    return false;
                }
                if key.bare_key == BareKey::Char('r') {
                    return self.scan();
                }
                let delta = match key.bare_key {
                    BareKey::Char('j') | BareKey::Down => 1,
                    BareKey::Char('k') | BareKey::Up => -1,
                    _ => return false,
                };
                if let (Some(id), Some(scope)) = (self.owner_tab, self.scope().map(str::to_owned)) {
                    self.views
                        .entry(id)
                        .or_default()
                        .step(&self.cache.rows(&scope), delta);
                    return true;
                }
                false
            }
            _ => false,
        }
    }
    fn render(&mut self, rows: usize, cols: usize) {
        let mut lines = vec!["Shared Hub (read-only)".to_string()];
        if let Some(error) = self.failure.as_ref() {
            lines.push(error.clone());
        } else if !self.allowed {
            lines.push(
                if self.denied {
                    "Permission denied; no reads"
                } else {
                    "Awaiting native permissions"
                }
                .into(),
            );
        } else if self.clients != 1 {
            lines.push("Paused: requires one client".into());
        } else if self.pending.is_some() {
            lines.push("Moving; awaiting receipt".into());
        } else if let (Some(id), Some(scope)) = (self.owner_tab, self.scope().map(str::to_owned)) {
            lines.push(format!("scope: {scope}"));
            let agents = self.cache.rows(&scope);
            let reserved = 3
                + usize::from(self.diagnostics)
                + usize::from(self.cache.skipped > 0 || self.cache.capped);
            let capacity = rows.saturating_sub(reserved);
            lines.extend(
                self.views
                    .entry(id)
                    .or_default()
                    .render(&agents, capacity, cols),
            );
            if agents.is_empty() {
                lines.push("No reported agents".into());
            }
        } else {
            lines.push("Unmapped tab; no agent data".into());
        }
        if self.diagnostics {
            lines.push(format!(
                "scan={} read={} agents={} c={}",
                self.scans, self.reads, self.cache.records, self.client_id
            ));
        }
        if self.allowed && (self.cache.skipped > 0 || self.cache.capped) {
            lines.push(format!(
                "Partial: skipped {}{}",
                self.cache.skipped,
                if self.cache.capped {
                    " / scan capped"
                } else {
                    ""
                }
            ));
        }
        lines.push(
            if self.allowed {
                "j/k select r:refresh q:close"
            } else {
                "Close via Zellij pane controls"
            }
            .into(),
        );
        for line in lines.into_iter().take(rows) {
            println!("{}", text(&line, cols));
        }
    }
}
