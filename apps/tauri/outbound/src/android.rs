//! Use Android's ProxySelector so per-network changes and exclusion lists
//! apply to Rust sockets as well as requests made by the Java runtime.
use jni::{
    JNIEnv, JavaVM,
    objects::{JString, JValue},
};
use std::sync::OnceLock;

static VM: OnceLock<JavaVM> = OnceLock::new();

pub fn register(env: &JNIEnv<'_>) {
    if VM.get().is_none()
        && let Ok(vm) = env.get_java_vm()
    {
        let _ = VM.set(vm);
    }
}

pub(super) fn system_proxy(origin: &str) -> Option<String> {
    let mut env = VM.get()?.attach_current_thread().ok()?;
    let result: jni::errors::Result<Option<String>> = env.with_local_frame(20, |env| {
        let selector = env
            .call_static_method(
                "java/net/ProxySelector",
                "getDefault",
                "()Ljava/net/ProxySelector;",
                &[],
            )?
            .l()?;
        if selector.is_null() {
            return Ok(None);
        }
        let text = env.new_string(origin)?;
        let uri = env.new_object(
            "java/net/URI",
            "(Ljava/lang/String;)V",
            &[JValue::Object(&text)],
        )?;
        let list = env
            .call_method(
                selector,
                "select",
                "(Ljava/net/URI;)Ljava/util/List;",
                &[JValue::Object(&uri)],
            )?
            .l()?;
        if env.call_method(&list, "isEmpty", "()Z", &[])?.z()? {
            return Ok(None);
        }
        let proxy = env
            .call_method(list, "get", "(I)Ljava/lang/Object;", &[JValue::Int(0)])?
            .l()?;
        let kind = env
            .call_method(&proxy, "type", "()Ljava/net/Proxy$Type;", &[])?
            .l()?;
        let http = env
            .get_static_field("java/net/Proxy$Type", "HTTP", "Ljava/net/Proxy$Type;")?
            .l()?;
        if !env.is_same_object(kind, http)? {
            return Ok(None);
        }
        let address = env
            .call_method(proxy, "address", "()Ljava/net/SocketAddress;", &[])?
            .l()?;
        let host = JString::from(
            env.call_method(&address, "getHostString", "()Ljava/lang/String;", &[])?
                .l()?,
        );
        let host = String::from(env.get_string(&host)?);
        let port = env.call_method(address, "getPort", "()I", &[])?.i()?;
        let host = if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host
        };
        Ok(Some(format!("http://{host}:{port}")))
    });
    if result.is_err() {
        let _ = env.exception_clear();
    }
    result.ok().flatten()
}
