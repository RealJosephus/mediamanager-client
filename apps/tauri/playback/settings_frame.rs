use tauri::http::{Request, Response, StatusCode};

pub fn serve(request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    if request.method() != "GET" || request.uri().path() != "/editor" {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Vec::new())
            .unwrap();
    }
    Response::builder()
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Security-Policy", "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline' blob:; worker-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'")
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .header("Cross-Origin-Embedder-Policy", "require-corp")
        .header("Referrer-Policy", "no-referrer")
        .header("X-Content-Type-Options", "nosniff")
        .body(include_bytes!("../../web/src/settings-frame.html").to_vec())
        .unwrap()
}
