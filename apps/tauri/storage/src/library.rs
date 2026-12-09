use super::MediaStore;
use rusqlite::{Error, OptionalExtension, Result, params, types::Type};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectionSlot {
    slot_id: String,
    plugin_id: String,
    server_id: String,
    server_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    username: Option<String>,
    device_id: String,
    capabilities: Vec<String>,
    playable: bool,
    is_api_key_admin: bool,
    enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum LibraryStorageRequest {
    ListSlots,
    UpsertSlot {
        slot: ConnectionSlot,
    },
    DeleteSlot {
        slot_id: String,
    },
    SwapPriorities {
        first: String,
        second: String,
    },
    ActiveSlot,
    SetActiveSlot {
        slot_id: String,
    },
    PluginEnabledStates,
    SetPluginEnabled {
        plugin_id: String,
        enabled: bool,
    },
    ClearScope {
        plugin_id: String,
        slot_id: String,
    },
    Get {
        plugin_id: String,
        slot_id: String,
        key: String,
    },
    Set {
        plugin_id: String,
        slot_id: String,
        key: String,
        value: String,
        updated_at: i64,
    },
    Delete {
        plugin_id: String,
        slot_id: String,
        key: String,
    },
    ListKeys {
        plugin_id: String,
        slot_id: String,
    },
}

fn validate_scope(plugin_id: &str, slot_id: &str) -> Result<()> {
    let bytes = plugin_id.as_bytes();
    let alphanumeric = |value: &u8| value.is_ascii_lowercase() || value.is_ascii_digit();
    if !(3..=64).contains(&bytes.len())
        || !bytes.first().is_some_and(alphanumeric)
        || !bytes.last().is_some_and(alphanumeric)
        || bytes
            .iter()
            .any(|byte| !alphanumeric(byte) && *byte != b'-')
        || slot_id.is_empty()
        || slot_id.contains(':')
        || slot_id.chars().any(char::is_whitespace)
    {
        return Err(Error::InvalidParameterName(
            "Invalid plugin storage scope".into(),
        ));
    }
    Ok(())
}

fn validate_key(key: &str) -> Result<()> {
    if key.is_empty() || key.contains("::") {
        return Err(Error::InvalidParameterName(
            "Invalid plugin storage key".into(),
        ));
    }
    Ok(())
}

impl MediaStore {
    pub fn library_storage(&mut self, request: LibraryStorageRequest) -> Result<Value> {
        use LibraryStorageRequest::*;
        match request {
            ListSlots => {
                let mut statement = self.0.prepare(
                    "SELECT slot_id, plugin_id, server_id, server_name, address, user_id, username,
                            device_id, capabilities_json, playable, is_api_key_admin, enabled, priority_rank
                     FROM connection_slot ORDER BY priority_rank ASC, slot_id ASC",
                )?;
                let rows = statement.query_map([], |row| {
                    let capabilities =
                        serde_json::from_str(&row.get::<_, String>(8)?).map_err(|error| {
                            Error::FromSqlConversionFailure(8, Type::Text, Box::new(error))
                        })?;
                    let slot = ConnectionSlot {
                        slot_id: row.get(0)?,
                        plugin_id: row.get(1)?,
                        server_id: row.get(2)?,
                        server_name: row.get(3)?,
                        address: row.get(4)?,
                        user_id: row.get(5)?,
                        username: row.get(6)?,
                        device_id: row.get(7)?,
                        capabilities,
                        playable: row.get(9)?,
                        is_api_key_admin: row.get(10)?,
                        enabled: row.get(11)?,
                    };
                    let mut value = json!(slot);
                    value["priorityRank"] = json!(row.get::<_, i64>(12)?);
                    Ok(value)
                })?;
                Ok(Value::Array(rows.collect::<Result<Vec<_>>>()?))
            }
            UpsertSlot { slot } => {
                validate_scope(&slot.plugin_id, &slot.slot_id)?;
                self.0.execute(
                    "INSERT INTO connection_slot (
                       slot_id, plugin_id, server_id, server_name, address, user_id, username, device_id,
                       capabilities_json, playable, is_api_key_admin, enabled, priority_rank
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                       COALESCE((SELECT MAX(priority_rank) + 1 FROM connection_slot), 0))
                     ON CONFLICT(slot_id) DO UPDATE SET
                       plugin_id = excluded.plugin_id, server_id = excluded.server_id, server_name = excluded.server_name,
                       address = excluded.address, user_id = excluded.user_id, username = excluded.username,
                       device_id = excluded.device_id, capabilities_json = excluded.capabilities_json,
                       playable = excluded.playable, is_api_key_admin = excluded.is_api_key_admin, enabled = excluded.enabled",
                    params![slot.slot_id, slot.plugin_id, slot.server_id, slot.server_name, slot.address, slot.user_id,
                        slot.username, slot.device_id, json!(slot.capabilities).to_string(), slot.playable, slot.is_api_key_admin, slot.enabled],
                )?;
                Ok(Value::Null)
            }
            DeleteSlot { slot_id } => {
                self.delete_connection_slot(&slot_id)?;
                Ok(Value::Null)
            }
            SwapPriorities { first, second } => {
                self.0.execute(
                    "WITH ranks AS MATERIALIZED (
                       SELECT slot_id, priority_rank FROM connection_slot WHERE slot_id IN (?1, ?2)
                     ) UPDATE connection_slot SET priority_rank = (SELECT priority_rank FROM ranks WHERE slot_id <> connection_slot.slot_id)
                     WHERE slot_id IN (?1, ?2) AND (SELECT COUNT(*) FROM ranks) = 2", [first, second],
                )?;
                Ok(Value::Null)
            }
            ActiveSlot => {
                let id: Option<String> = self
                    .0
                    .query_row(
                        "SELECT value FROM library_preference WHERE name = 'active_slot'",
                        [],
                        |row| row.get(0),
                    )
                    .optional()?;
                Ok(json!(id))
            }
            SetActiveSlot { slot_id } => {
                self.0.execute(
                    "INSERT INTO library_preference (name, value)
                    SELECT 'active_slot', slot_id FROM connection_slot WHERE slot_id = ?1
                    ON CONFLICT(name) DO UPDATE SET value = excluded.value",
                    [slot_id],
                )?;
                Ok(Value::Null)
            }
            PluginEnabledStates => {
                let mut statement = self
                    .0
                    .prepare("SELECT plugin_id, enabled FROM source_plugin_preference")?;
                let states = statement.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?))
                })?;
                Ok(json!(states.collect::<Result<Vec<_>>>()?))
            }
            SetPluginEnabled { plugin_id, enabled } => {
                self.0.execute(
                    "INSERT INTO source_plugin_preference (plugin_id, enabled) VALUES (?1, ?2)
                     ON CONFLICT(plugin_id) DO UPDATE SET enabled = excluded.enabled",
                    params![plugin_id, enabled],
                )?;
                Ok(Value::Null)
            }
            ClearScope { plugin_id, slot_id } => {
                validate_scope(&plugin_id, &slot_id)?;
                self.0.execute(
                    "DELETE FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2",
                    [plugin_id, slot_id],
                )?;
                Ok(Value::Null)
            }
            Get {
                plugin_id,
                slot_id,
                key,
            } => {
                validate_scope(&plugin_id, &slot_id)?;
                validate_key(&key)?;
                Ok(json!(self.plugin_storage_get(&plugin_id, &slot_id, &key)?))
            }
            Set {
                plugin_id,
                slot_id,
                key,
                value,
                updated_at,
            } => {
                validate_scope(&plugin_id, &slot_id)?;
                validate_key(&key)?;
                self.plugin_storage_set(&plugin_id, &slot_id, &key, &value, updated_at)?;
                Ok(Value::Null)
            }
            Delete {
                plugin_id,
                slot_id,
                key,
            } => {
                validate_scope(&plugin_id, &slot_id)?;
                validate_key(&key)?;
                self.0.execute("DELETE FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2 AND storage_key = ?3",
                    [plugin_id, slot_id, key])?;
                Ok(Value::Null)
            }
            ListKeys { plugin_id, slot_id } => {
                validate_scope(&plugin_id, &slot_id)?;
                let mut statement = self.0.prepare(
                    "SELECT storage_key FROM plugin_storage WHERE plugin_id = ?1 AND instance_slot_id = ?2 ORDER BY storage_key ASC",
                )?;
                let keys =
                    statement.query_map([plugin_id, slot_id], |row| row.get::<_, String>(0))?;
                Ok(json!(keys.collect::<Result<Vec<_>>>()?))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reopens_slots_and_preferences_via_the_typed_library_bridge() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("library.sqlite3");
        let slot = |id: &str| {
            json!({
                "slotId": id, "pluginId": "source-fixture", "serverId": "server", "serverName": "Server",
                "deviceId": id, "capabilities": ["playback"], "playable": true, "enabled": true, "isApiKeyAdmin": false,
            })
        };
        let execute = |db: &mut MediaStore, request| {
            db.library_storage(serde_json::from_value(request).unwrap())
                .unwrap()
        };
        {
            let mut store = MediaStore::open(&path).unwrap();
            for name in ["one", "two"] {
                execute(
                    &mut store,
                    json!({ "operation": "upsertSlot", "slot": slot(name) }),
                );
                execute(
                    &mut store,
                    json!({ "operation": "set", "pluginId": "source-fixture", "slotId": name,
                    "key": "session", "value": format!("token-{name}"), "updatedAt": 1 }),
                );
            }
            execute(
                &mut store,
                json!({ "operation": "setActiveSlot", "slotId": "two" }),
            );
            execute(
                &mut store,
                json!({ "operation": "swapPriorities", "first": "one", "second": "two" }),
            );
            execute(
                &mut store,
                json!({ "operation": "setPluginEnabled", "pluginId": "source-metadata", "enabled": true }),
            );
        }
        let mut store = MediaStore::open(&path).unwrap();
        let slots = execute(&mut store, json!({ "operation": "listSlots" }));
        assert_eq!(slots[0]["slotId"], "two");
        assert_eq!(slots[1]["slotId"], "one");
        assert_eq!(
            execute(&mut store, json!({ "operation": "activeSlot" })),
            "two"
        );
        assert_eq!(
            execute(&mut store, json!({ "operation": "pluginEnabledStates" })),
            json!([["source-metadata", true]])
        );
        execute(
            &mut store,
            json!({ "operation": "deleteSlot", "slotId": "two" }),
        );
        for (id, value) in [("one", json!("token-one")), ("two", Value::Null)] {
            assert_eq!(
                execute(
                    &mut store,
                    json!({ "operation": "get", "pluginId": "source-fixture", "slotId": id, "key": "session" })
                ),
                value
            );
        }
        assert_eq!(
            execute(&mut store, json!({ "operation": "activeSlot" })),
            Value::Null
        );
        assert!(
            serde_json::from_value::<LibraryStorageRequest>(
                json!({"operation": "query", "sql": "SELECT 1"})
            )
            .is_err()
        );
    }
}
