use crate::{
    api, commands,
    dom::*,
    state::{self, array, string},
};
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{HtmlElement, HtmlInputElement, PointerEvent};
thread_local! {static PEERS:RefCell<HashMap<String,(Value,f64)>>=RefCell::new(HashMap::new());static LAST_SEND:Cell<f64>=const{Cell::new(0.)};static UPDATE:RefCell<Value>=const{RefCell::new(Value::Null)};static BUSY:Cell<bool>=const{Cell::new(false)};}
const COLORS: [&str; 8] = [
    "#F24822", "#0D99FF", "#FFC700", "#14AE5C", "#9747FF", "#FF24BD", "#FF8A00", "#00C2C7",
];
fn color(s: &str) -> &str {
    if s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|c| c.is_ascii_hexdigit()) {
        s
    } else {
        "#0D99FF"
    }
}
fn native() -> bool {
    js_sys::Reflect::get(&window(), &"__TAURI_INTERNALS__".into())
        .map(|v| !v.is_undefined())
        .unwrap_or(false)
        || js_sys::Reflect::get(&window(), &"sheetDesktop".into())
            .map(|v| !v.is_undefined())
            .unwrap_or(false)
}
async fn invoke(command: &str, args: Value) -> Result<JsValue, String> {
    let internals =
        js_sys::Reflect::get(&window(), &"__TAURI_INTERNALS__".into()).map_err(error)?;
    let f = js_sys::Reflect::get(&internals, &"invoke".into())
        .map_err(error)?
        .dyn_into::<js_sys::Function>()
        .map_err(error)?;
    let args = js_sys::JSON::parse(&args.to_string()).map_err(error)?;
    let promise = f
        .call2(&internals, &command.into(), &args)
        .map_err(error)?
        .dyn_into::<js_sys::Promise>()
        .map_err(error)?;
    JsFuture::from(promise).await.map_err(error)
}
pub fn init() {
    let ua = window().navigator().user_agent().unwrap_or_default();
    if let Some(root) = document().document_element() {
        let _ = root.set_attribute("data-theme", "dark");
        if native() {
            let _ = root.class_list().add_1("in-app");
            if ua.contains("Mac") {
                let _ = root.class_list().add_1("mac-window-controls");
            }
            if ua.contains("Windows") {
                let _ = root.class_list().add_2("win", "native-win-controls");
            }
        }
    }
    if native() {
        crate::run(async {
            let _ = invoke("sheet_window", json!({"action":"theme-dark"})).await;
            Ok(())
        });
    }
    listen(document().as_ref(), "click", |e| {
        if let Some(b) = closest(&e, "[data-service]") {
            let action = b.get_attribute("data-service").unwrap_or_default();
            match action.as_str() {
                "team-show" => {
                    if let Some(i) =
                        el("team-key").and_then(|e| e.dyn_into::<HtmlInputElement>().ok())
                    {
                        let show = i.type_() == "password";
                        i.set_type(if show { "text" } else { "password" });
                        b.set_text_content(Some(if show { "Hide" } else { "Show" }));
                    }
                }
                "team-color" => {
                    let c = b.get_attribute("data-color").unwrap_or_default();
                    if let Some(e) =
                        el("team-color").and_then(|e| e.dyn_into::<HtmlInputElement>().ok())
                    {
                        e.set_value(&c);
                    }
                    for x in all("[data-service=team-color]") {
                        let _ = x.set_attribute("aria-pressed", &(x == b).to_string());
                    }
                }
                "team-save" => {
                    let _ = b.set_attribute("disabled", "");
                    crate::run(async move {
                        let result=api::post("/api/team",json!({"server":input("team-server").trim(),"teamKey":input("team-key"),"name":input("team-name"),"color":input("team-color")})).await;
                        let _ = b.remove_attribute("disabled");
                        let team = result?;
                        state::update(|s| s.team = team);
                        close_dialog();
                        render();
                        Ok(())
                    });
                }
                "team-profile-save" => {
                    let _ = b.set_attribute("disabled", "");
                    crate::run(async move {
                        let server = state::read(|s| string(&s.team["config"]["server"]));
                        let result = api::post(
                            "/api/team",
                            json!({"server":server,"name":input("team-name"),"color":input("team-color")}),
                        )
                        .await;
                        let _ = b.remove_attribute("disabled");
                        let team = result?;
                        state::update(|s| s.team = team);
                        toast("Profile saved", false);
                        render();
                        Ok(())
                    });
                }
                "team-login" => {
                    let _ = b.set_attribute("disabled", "");
                    crate::run(async move {
                        let server = input("cloud-server");
                        let invite = input("cloud-invite");
                        let result = api::post(
                            "/api/team/login-start",
                            json!({"server": server.trim(), "invite": invite.trim()}),
                        )
                        .await;
                        let _ = b.remove_attribute("disabled");
                        let res = result?;
                        let url = string(&res["url"]);
                        if url.is_empty() {
                            return Err("Could not start sign-in".into());
                        }
                        let _ = window().open_with_url_and_target(&url, "_blank");
                        toast("Finish sign-in in your browser, then return to Sheet", false);
                        Ok(())
                    });
                }
                "team-switch-go" => {
                    let _ = b.set_attribute("disabled", "");
                    crate::run(async move {
                        let team_id = input("team-switch");
                        let result = api::post(
                            "/api/team/cloud",
                            json!({"op": "switch_team", "teamId": team_id}),
                        )
                        .await;
                        let _ = b.remove_attribute("disabled");
                        let res = result?;
                        state::update(|s| s.team = res["status"].clone());
                        render();
                        open_team().await?;
                        toast("Switched team", false);
                        Ok(())
                    });
                }
                "team-create" => {
                    let _ = b.set_attribute("disabled", "");
                    crate::run(async move {
                        let name = input("team-new-name");
                        let result = api::post(
                            "/api/team/cloud",
                            json!({"op": "create_team", "name": name.trim()}),
                        )
                        .await;
                        let _ = b.remove_attribute("disabled");
                        let res = result?;
                        state::update(|s| s.team = res["status"].clone());
                        render();
                        open_team().await?;
                        toast("Created and switched to new team", false);
                        Ok(())
                    });
                }
                "team-invite-create" => {
                    let _ = b.set_attribute("disabled", "");
                    crate::run(async move {
                        let email = input("team-invite-email");
                        let role = input("team-invite-role");
                        let result = api::post(
                            "/api/team/cloud",
                            json!({"op": "invite", "email": email.trim(), "role": role}),
                        )
                        .await;
                        let _ = b.remove_attribute("disabled");
                        let res = result?;
                        let url = string(&res["url"]);
                        if !url.is_empty() {
                            let _ = copy(&url).await;
                        }
                        open_team().await?;
                        toast("Invite created & link copied to clipboard", false);
                        Ok(())
                    });
                }
                "team-invite-copy" => {
                    let url = b.get_attribute("data-url").unwrap_or_default();
                    crate::run(async move { copy(&url).await });
                }
                "team-invite-revoke" => {
                    let invite_id = b.get_attribute("data-invite").unwrap_or_default();
                    let _ = b.set_attribute("disabled", "");
                    crate::run(async move {
                        let result = api::post(
                            "/api/team/cloud",
                            json!({"op": "revoke_invite", "inviteId": invite_id}),
                        )
                        .await;
                        let _ = b.remove_attribute("disabled");
                        result?;
                        open_team().await?;
                        toast("Invite revoked", false);
                        Ok(())
                    });
                }
                "team-invite-accept" => {
                    let _ = b.set_attribute("disabled", "");
                    crate::run(async move {
                        let token = input("team-join-token");
                        let result = api::post(
                            "/api/team/cloud",
                            json!({"op": "accept_invite", "token": token.trim()}),
                        )
                        .await;
                        let _ = b.remove_attribute("disabled");
                        let res = result?;
                        state::update(|s| s.team = res["status"].clone());
                        render();
                        open_team().await?;
                        toast("Joined team!", false);
                        Ok(())
                    });
                }
                "team-member-remove" => {
                    let user_id = b.get_attribute("data-user").unwrap_or_default();
                    let _ = b.set_attribute("disabled", "");
                    crate::run(async move {
                        let result = api::post(
                            "/api/team/cloud",
                            json!({"op": "remove_member", "userId": user_id}),
                        )
                        .await;
                        let _ = b.remove_attribute("disabled");
                        result?;
                        open_team().await?;
                        toast("Member removed", false);
                        Ok(())
                    });
                }
                "team-leave" => crate::run(async {
                    let team = api::post("/api/team/leave", json!({})).await?;
                    state::update(|s| s.team = team);
                    close_dialog();
                    render();
                    Ok(())
                }),
                "follow" => {
                    let id = b.get_attribute("data-peer").unwrap_or_default();
                    let peer = state::read(|s| {
                        array(&s.team["peers"])
                            .into_iter()
                            .find(|p| p["deviceId"].as_str() == Some(&id))
                    });
                    if let Some(p) = peer {
                        crate::run(async move {
                            if p["pageId"] != state::read(|s| s.file["activePageId"].clone()) {
                                api::ui("set_active_page", json!({"pageId":p["pageId"]})).await?;
                            }
                            crate::canvas::zoom_to_fit(None);
                            Ok(())
                        });
                    }
                }
                _ => {}
            }
        }
    });
    if let Some(c) = el("canvas") {
        listen(c.as_ref(), "pointermove", |e| {
            if state::read(|s| s.team["status"] == "off" || s.active_file_id.is_none()) {
                return;
            }
            let now = js_sys::Date::now();
            if LAST_SEND.with(|s| now - s.get() < 50.) {
                return;
            }
            LAST_SEND.with(|s| s.set(now));
            let Some(e) = e.dyn_ref::<PointerEvent>() else {
                return;
            };
            let Some(world) = el("world") else { return };
            let r = world.get_bounding_client_rect();
            let z = crate::canvas::zoom();
            let body = state::read(
                |s| json!({"fileId":s.file["id"],"pageId":s.file["activePageId"],"x":(e.client_x()as f64-r.left())/z,"y":(e.client_y()as f64-r.top())/z}),
            );
            wasm_bindgen_futures::spawn_local(async move {
                let _ = api::post("/api/presence", body).await;
            });
        });
        listen(c.as_ref(), "pointerleave", |_| hide_presence());
    }
    listen(window().as_ref(), "blur", |_| hide_presence());
    listen(window().as_ref(), "beforeunload", |e| {
        if api::pending() > 0 || crate::canvas::is_editing() {
            e.prevent_default();
            if let Some(e) = e.dyn_ref::<web_sys::BeforeUnloadEvent>() {
                e.set_return_value("Changes are still saving");
            }
        }
    });
}
fn hide_presence() {
    if state::read(|s| s.team["status"] == "off") {
        return;
    }
    let body = state::read(
        |s| json!({"fileId":s.file["id"],"pageId":s.file["activePageId"],"x":null,"y":null}),
    );
    wasm_bindgen_futures::spawn_local(async move {
        let _ = api::post("/api/presence", body).await;
    });
}
pub fn render() {
    let s = state::read(Clone::clone);
    let status = s.team["status"].as_str().unwrap_or("off");
    let label = if !s.connected {
        "Reconnecting to Sheet…".into()
    } else {
        match status {
            "connecting" => "Connecting…".into(),
            "offline" => "Offline · saved locally".into(),
            "online" => {
                let pending = s.team["pending"].as_u64().unwrap_or(0);
                if pending > 0 {
                    format!("Syncing {pending} changes…")
                } else {
                    format!("Synced · {} online", array(&s.team["peers"]).len() + 1)
                }
            }
            _ => "Local only".into(),
        }
    };
    text("connection", &label);
    if let Some(e) = el("connection") {
        e.set_class_name(&format!("team-status {}", esc(status)));
        let _ = e.set_attribute("title", s.team["error"].as_str().unwrap_or("Team settings"));
    }
    text("files-team-status-label", &label);
    let team_name = string(&s.team["config"]["teamName"]);
    text(
        "files-workspace-label",
        if status == "off" {
            "Personal workspace"
        } else if !team_name.is_empty() {
            &team_name
        } else {
            "Team workspace"
        },
    );
    if let Some(e) = el("files-team-status") {
        let _ = e.set_attribute("data-state", status);
        let _ = e.set_attribute("aria-label", &format!("Team settings: {label}"));
    }
    let working = !array(&s.file["working"]).is_empty();
    html(
        "local-presence",
        &format!(
            "<span class=\"avatar you\" title=You>Y</span>{}",
            if working || s.activity.iter().any(|a| a["source"] == "agent") {
                format!(
                    "<span class=\"avatar agent {}\" title=\"Agent {}\">{}</span>",
                    if working { "active" } else { "" },
                    if working { "working" } else { "connected" },
                    icon("agent")
                )
            } else {
                String::new()
            }
        ),
    );
    html("team-presence",&array(&s.team["peers"]).iter().filter(|p|p["online"]==true&&p["fileId"]==s.file["id"]).map(|p|{let name=string(&p["name"]);let initials=name.split_whitespace().take(2).filter_map(|s|s.chars().next()).collect::<String>();format!("<button class=\"avatar peer-avatar\" data-service=follow data-peer=\"{}\" title=\"Follow {}\" aria-label=\"Follow {}\" style=\"background:{}\">{}</button>",esc(&string(&p["deviceId"])),esc(&name),esc(&name),color(p["color"].as_str().unwrap_or("")),esc(&initials))}).collect::<String>());
    render_cursors();
}
pub async fn open_team() -> Result<(), String> {
    let data = api::get("/api/team").await?;
    let c = &data["config"];
    let current = c["color"].as_str().unwrap_or(COLORS[0]);
    let swatches = COLORS
        .iter()
        .map(|col| {
            format!(
                "<button type=button data-service=team-color data-color=\"{col}\" aria-label=\"{col}\" aria-pressed={} style=\"--swatch:{col}\"></button>",
                *col == current
            )
        })
        .collect::<String>();

    if c["mode"] == "account" {
        let acct = api::post("/api/team/cloud", json!({"op": "account"})).await.ok();
        let active_id = string(&c["teamId"]);
        let my_uid = string(&c["userId"]);
        let my_role = acct
            .as_ref()
            .and_then(|a| a["role"].as_str())
            .unwrap_or("member");
        let can_manage = my_role == "owner" || my_role == "admin";

        let team_options = acct
            .as_ref()
            .map(|a| {
                array(&a["teams"])
                    .iter()
                    .map(|t| {
                        let id = string(&t["id"]);
                        let name = string(&t["name"]);
                        let role = string(&t["role"]);
                        format!(
                            "<option value=\"{}\"{}>{} ({})</option>",
                            esc(&id),
                            if id == active_id { " selected" } else { "" },
                            esc(&name),
                            esc(&role)
                        )
                    })
                    .collect::<String>()
            })
            .unwrap_or_else(|| {
                format!(
                    "<option value=\"{}\" selected>{}</option>",
                    esc(&active_id),
                    esc(&string(&c["teamName"]))
                )
            });

        let members_html = acct
            .as_ref()
            .map(|a| {
                array(&a["members"])
                    .iter()
                    .map(|m| {
                        let uid = string(&m["userId"]);
                        let mname = string(&m["name"]);
                        let memail = string(&m["email"]);
                        let mrole = string(&m["role"]);
                        let rm = if can_manage && mrole != "owner" && uid != my_uid {
                            format!(
                                "<button type=button class=\"button danger\" data-service=team-member-remove data-user=\"{}\">Remove</button>",
                                esc(&uid)
                            )
                        } else {
                            String::new()
                        };
                        format!(
                            "<div class=team-member-row><div class=team-member-info><strong>{}</strong><span>{}</span></div><div class=team-member-actions><span class=team-badge>{}</span>{}</div></div>",
                            esc(&mname),
                            esc(&memail),
                            esc(&mrole),
                            rm
                        )
                    })
                    .collect::<String>()
            })
            .unwrap_or_default();

        let invites_html = acct
            .as_ref()
            .map(|a| {
                array(&a["invites"])
                    .iter()
                    .map(|inv| {
                        let iid = string(&inv["id"]);
                        let iemail = inv["email"].as_str().unwrap_or("Anyone with link");
                        let irole = string(&inv["role"]);
                        let iurl = string(&inv["url"]);
                        let revoke = if can_manage {
                            format!(
                                "<button type=button class=\"button danger\" data-service=team-invite-revoke data-invite=\"{}\">Revoke</button>",
                                esc(&iid)
                            )
                        } else {
                            String::new()
                        };
                        format!(
                            "<div class=team-member-row><div class=team-member-info><strong>{}</strong><span>Pending {} invite</span></div><div class=team-member-actions><button type=button class=button data-service=team-invite-copy data-url=\"{}\">Copy link</button>{}</div></div>",
                            esc(iemail),
                            esc(&irole),
                            esc(&iurl),
                            revoke
                        )
                    })
                    .collect::<String>()
            })
            .unwrap_or_default();

        let invite_section = if can_manage {
            format!(
                "<div class=team-card><p class=team-section-title>Add someone to your team</p><div class=team-row><input id=team-invite-email type=email placeholder=\"teammate@example.com (optional)\"><select id=team-invite-role class=team-role-select><option value=member selected>Member</option><option value=admin>Admin</option></select><button type=button class=\"button primary\" data-service=team-invite-create>Invite</button></div><p class=team-hint>Creates a shareable invite link and copies it to your clipboard.</p>{}</div>",
                if invites_html.is_empty() {
                    String::new()
                } else {
                    format!("<div class=team-list>{invites_html}</div>")
                }
            )
        } else {
            String::new()
        };

        let body = format!(
            "<div class=team-form>\
            <div class=team-account-bar><span>Signed in as <strong>{}</strong></span><span>{}</span></div>\
            <div class=team-card>\
              <p class=team-section-title>Active team</p>\
              <div class=team-row><select id=team-switch>{team_options}</select><button type=button class=button data-service=team-switch-go>Switch</button></div>\
              <div class=team-row><input id=team-new-name type=text maxlength=80 placeholder=\"New team name…\"><button type=button class=button data-service=team-create>Create team</button></div>\
            </div>\
            <div class=team-card>\
              <p class=team-section-title>Members</p>\
              <div class=team-list>{}</div>\
            </div>\
            {invite_section}\
            <details class=team-details><summary>Join another team or edit profile</summary>\
              <div class=team-form>\
                <label>Join with invite link<div class=team-row><input id=team-join-token type=text placeholder=\"https://sheet.cernan.co/invite/…\"><button type=button class=button data-service=team-invite-accept>Join</button></div></label>\
                <label>Your display name<input id=team-name maxlength=100 value=\"{}\" autocomplete=name></label>\
                <input id=team-color type=hidden value=\"{}\">\
                <div class=team-colors role=group aria-label=\"Your colour\">{swatches}</div>\
                <button type=button class=button data-service=team-profile-save>Save profile</button>\
              </div>\
            </details>\
            <p class=team-error>{}</p>\
            </div>",
            esc(&string(&c["userEmail"])),
            esc(&string(&c["server"])),
            if members_html.is_empty() {
                "<p class=team-hint>Could not load team members right now.</p>".to_owned()
            } else {
                members_html
            },
            esc(&string(&c["name"])),
            esc(current),
            esc(&string(&data["error"])),
        );
        let actions = "<button class=button data-close-dialog>Close</button><button class=\"button danger\" data-service=team-leave>Sign out</button>";
        open_dialog("Team", &body, actions);
        return Ok(());
    }

    let default_server = if c.is_null() {
        "https://sheet.cernan.co".to_owned()
    } else {
        string(&c["server"])
    };
    let key_open = if c.is_null() { "" } else { " open" };
    let body = format!(
        "<div class=team-form>\
        <div class=team-card>\
          <p class=team-section-title>Sheet Cloud account</p>\
          <label>Cloud server<input id=cloud-server type=url placeholder=https://sheet.cernan.co value=\"{}\" autocomplete=url></label>\
          <label>Invite link (optional)<input id=cloud-invite type=text placeholder=\"Paste a team invite link if you have one\"></label>\
          <button type=button class=\"button primary\" data-service=team-login>Sign in / Create account in browser</button>\
        </div>\
        <details class=team-details{key_open}><summary>Self-hosted / shared team key</summary>\
          <div class=team-form>\
            <label>Server address<input id=team-server type=url placeholder=https://sheet.example value=\"{}\" autocomplete=url></label>\
            <label>Team key<div class=team-key><input id=team-key type=password autocomplete=off placeholder=\"{}\"><button class=button data-service=team-show>Show</button></div></label>\
            <label>Your name<input id=team-name maxlength=100 value=\"{}\" autocomplete=name></label>\
            <input id=team-color type=hidden value=\"{}\">\
            <div class=team-colors role=group aria-label=\"Your colour\">{swatches}</div>\
          </div>\
        </details>\
        <p class=team-error>{}</p>\
        </div>",
        esc(&default_server),
        esc(&string(&c["server"])),
        if c.is_null() {
            "Shared team key"
        } else {
            "Leave blank to keep current key"
        },
        esc(&string(&c["name"])),
        esc(current),
        esc(&string(&data["error"]))
    );
    let actions = format!(
        "<button class=button data-close-dialog>Cancel</button>{}<button class=\"button primary\" data-service=team-save>{}</button>",
        if c.is_null() {
            ""
        } else {
            "<button class=\"button danger\" data-service=team-leave>Leave team</button>"
        },
        if c.is_null() { "Join with key" } else { "Save" }
    );
    open_dialog("Team settings", &body, &actions);
    Ok(())
}
pub fn presence(v: Value) {
    let id = string(&v["deviceId"]);
    if id.is_empty() {
        return;
    }
    PEERS.with(|p| {
        p.borrow_mut().insert(id, (v, js_sys::Date::now()));
    });
    render_cursors();
    later(20500, render_cursors);
}
fn render_cursors() {
    // Runs for every teammate cursor move: read only what it needs.
    let (file_id, page_id, off) = state::read(|s| {
        (s.file["id"].clone(), s.file["activePageId"].clone(), s.team["status"] == "off")
    });
    let now = js_sys::Date::now();
    let mut markup = String::new();
    PEERS.with(|p|{let mut p=p.borrow_mut();p.retain(|_,(_,time)|now-*time<20000.);for(v,_)in p.values(){if v["fileId"]!=file_id||v["pageId"]!=page_id||v["x"].as_f64().is_none()||off{continue;}let x=v["x"].as_f64().unwrap_or(0.);let y=v["y"].as_f64().unwrap_or(0.);let z=crate::canvas::zoom();markup+=&format!("<div class=peer-cursor style=\"left:{x}px;top:{y}px;transform:scale({});transform-origin:0 0\"><svg width=16 height=20 viewBox=\"0 0 16 20\"><path d=\"M1 1 L1 16 L5 12 L8 19 L11 17.5 L8 11 L14 11 Z\" fill=\"{}\" stroke=white /></svg><span class=cursor-name style=\"background:{}\">{}</span></div>",1./z,color(v["color"].as_str().unwrap_or("")),color(v["color"].as_str().unwrap_or("")),esc(&string(&v["name"])));}});
    if el("cursors").is_none() {
        if let (Some(world), Ok(c)) = (el("world"), document().create_element("div")) {
            c.set_id("cursors");
            let _ = c.set_attribute("aria-hidden", "true");
            let _ = world.append_child(&c);
        }
    }
    html("cursors", &markup);
}
pub async fn reload() -> Result<(), String> {
    if BUSY.with(|b| b.replace(true)) {
        return Ok(());
    }
    let result = async {
        commands::flush_editors().await?;
        if native() {
            invoke("sheet_reload", json!({})).await?;
        } else {
            window().location().reload().map_err(error)?;
        }
        Ok(())
    }
    .await;
    BUSY.with(|b| b.set(false));
    result
}
pub async fn updates() -> Result<(), String> {
    // Downloads can take time. Keep the flushed editor unchanged until the
    // native command has drained the service and committed to restarting.
    struct InstallInputGuard {
        window: web_sys::Window,
        body: Option<HtmlElement>,
        had_inert: bool,
        events: Vec<&'static str>,
        listener: wasm_bindgen::closure::Closure<dyn FnMut(web_sys::Event)>,
    }
    impl Drop for InstallInputGuard {
        fn drop(&mut self) {
            for event in &self.events {
                let _ = self.window.remove_event_listener_with_callback_and_bool(
                    event,
                    self.listener.as_ref().unchecked_ref(),
                    true,
                );
            }
            if !self.had_inert {
                if let Some(body) = &self.body {
                    let _ = body.remove_attribute("inert");
                }
            }
        }
    }
    if BUSY.with(|b| b.replace(true)) {
        return Ok(());
    }
    let available = UPDATE.with(|u| u.borrow()["available"] == true);
    if let Some(b) = el("strip-update") {
        let _ = b.set_attribute("disabled", "");
        if let Ok(Some(l)) = b.query_selector(".update-label") {
            l.set_text_content(Some(if available {
                "Installing update…"
            } else {
                "Checking…"
            }));
        }
    }
    let result = async {
        if available && native() {
            let body = document().body();
            let mut input_guard = InstallInputGuard {
                window: window(),
                had_inert: body.as_ref().is_some_and(|b| b.has_attribute("inert")),
                body,
                events: Vec::new(),
                listener: wasm_bindgen::closure::Closure::new(|event: web_sys::Event| {
                    event.prevent_default();
                    event.stop_immediate_propagation();
                }),
            };
            for event in [
                "keydown",
                "keyup",
                "keypress",
                "beforeinput",
                "input",
                "paste",
                "cut",
                "drop",
                "click",
                "dblclick",
                "pointerdown",
                "pointermove",
                "pointerup",
                "mousedown",
                "mouseup",
                "touchstart",
                "touchmove",
                "touchend",
                "sheet:new-file",
                "sheet:close-tab",
                "sheet:present",
                "sheet:team",
                "sheet:show-files",
                "sheet:reload",
                "sheet:wrap-flex",
            ] {
                input_guard
                    .window
                    .add_event_listener_with_callback_and_bool(
                        event,
                        input_guard.listener.as_ref().unchecked_ref(),
                        true,
                    )
                    .map_err(error)?;
                input_guard.events.push(event);
            }
            if let Some(body) = &input_guard.body {
                body.set_attribute("inert", "").map_err(error)?;
            }
            commands::flush_editors().await?;
            toast("Downloading and installing update…", false);
            invoke("sheet_install_update", json!({})).await?;
            toast("Update ready. Restarting…", false);
            // The native process exits after this IPC response. Keep the page
            // inert until unload; an error above drops the guard and restores it.
            std::mem::forget(input_guard);
            return Ok(());
        }
        commands::flush_editors().await?;
        let data = api::post(
            if available {
                "/api/updates/install"
            } else {
                "/api/updates/check"
            },
            json!({}),
        )
        .await?;
        if !data["error"].is_null() {
            return Err(data["error"]["message"]
                .as_str()
                .or_else(|| data["error"].as_str())
                .unwrap_or("The update check failed")
                .to_string());
        }
        if available {
            toast("Update installed. Restarting…", false);
        } else {
            toast(
                &if data["available"] == true {
                    format!(
                        "Sheet {} is ready to install",
                        string(&data["latestVersion"])
                    )
                } else {
                    format!("Sheet {} is up to date", string(&data["currentVersion"]))
                },
                false,
            );
            UPDATE.with(|u| *u.borrow_mut() = data);
        }
        Ok(())
    }
    .await;
    BUSY.with(|b| b.set(false));
    if let Some(b) = el("strip-update") {
        let _ = b.remove_attribute("disabled");
        if let Ok(Some(l)) = b.query_selector(".update-label") {
            l.set_text_content(Some(if UPDATE.with(|u| u.borrow()["available"] == true) {
                "Install update"
            } else {
                "Check for updates"
            }));
        }
    }
    result
}
