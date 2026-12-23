//! Versioned newline-delimited JSON IPC shared with `hyprlinkd`.
//!
//! Envelopes mirror `packages/protocol`:
//! `{"v":1,"id":"...","method":"...","params":{}}`,
//! `{"v":1,"id":"...","ok":true,"result":{}}` and
//! `{"v":1,"event":"...","data":{}}`.

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
/// Matches `MAX_NAME_LENGTH` in `packages/protocol`.
pub const MAX_NAME_LENGTH: usize = 128;

fn empty_object() -> Value {
    Value::Object(serde_json::Map::new())
}

fn validate_name(field: &str, value: &str) -> Result<(), IpcError> {
    // Unicode scalar values (code points). Zod 4's `.max()` counts code
    // points too (verified: two emoji pass `z.string().max(2)`), so both
    // sides of the protocol agree. Valid UTF-8 has no unpaired surrogates.
    let length = value.chars().count();
    if length == 0 || length > MAX_NAME_LENGTH {
        return Err(IpcError::Malformed {
            message: format!("{field} must be 1..={MAX_NAME_LENGTH} characters"),
        });
    }
    Ok(())
}

#[derive(Debug)]
pub enum IpcError {
    FrameTooLarge {
        bytes: usize,
    },
    VersionMismatch {
        version: Option<u64>,
        id: Option<String>,
    },
    Malformed {
        message: String,
    },
    InvalidUtf8,
}

impl fmt::Display for IpcError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            IpcError::FrameTooLarge { bytes } => write!(
                formatter,
                "frame of {bytes} bytes exceeds the {MAX_FRAME_BYTES} byte limit"
            ),
            IpcError::VersionMismatch { version, .. } => match version {
                Some(version) => write!(formatter, "unsupported protocol version: {version}"),
                None => write!(formatter, "unsupported protocol version: missing"),
            },
            IpcError::Malformed { message } => write!(formatter, "malformed frame: {message}"),
            IpcError::InvalidUtf8 => write!(formatter, "frame is not valid UTF-8"),
        }
    }
}

impl std::error::Error for IpcError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub v: u32,
    pub id: String,
    pub method: String,
    #[serde(default = "empty_object")]
    pub params: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ErrorBody {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Response {
    pub v: u32,
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ErrorBody>,
}

impl Response {
    #[must_use]
    pub fn success(id: impl Into<String>, result: Value) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id: id.into(),
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    #[must_use]
    pub fn error(
        id: impl Into<String>,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id: id.into(),
            ok: false,
            result: None,
            error: Some(ErrorBody {
                code: code.into(),
                message: message.into(),
            }),
        }
    }

    fn validate(&self) -> Result<(), IpcError> {
        match (self.ok, self.result.is_some(), self.error.is_some()) {
            (true, true, false) | (false, false, true) => Ok(()),
            _ => Err(IpcError::Malformed {
                message: "response must have exactly one of result (ok) or error (not ok)"
                    .to_string(),
            }),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Event {
    pub v: u32,
    pub event: String,
    #[serde(default = "empty_object")]
    pub data: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Envelope {
    Request(Request),
    Response(Response),
    Event(Event),
}

impl Envelope {
    /// Parses one frame (without its trailing newline).
    pub fn parse(frame: &str) -> Result<Self, IpcError> {
        if frame.len() > MAX_FRAME_BYTES {
            return Err(IpcError::FrameTooLarge { bytes: frame.len() });
        }
        let value: Value = serde_json::from_str(frame).map_err(|error| IpcError::Malformed {
            message: error.to_string(),
        })?;
        let object = value.as_object().ok_or_else(|| IpcError::Malformed {
            message: "frame must be a JSON object".to_string(),
        })?;
        let id = object
            .get("id")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        match object.get("v").and_then(Value::as_u64) {
            Some(version) if version == u64::from(PROTOCOL_VERSION) => {}
            version => return Err(IpcError::VersionMismatch { version, id }),
        }
        let malformed = |error: serde_json::Error| IpcError::Malformed {
            message: error.to_string(),
        };
        if object.contains_key("method") {
            let request: Request = serde_json::from_value(value).map_err(malformed)?;
            validate_name("id", &request.id)?;
            validate_name("method", &request.method)?;
            if !request.params.is_object() {
                return Err(IpcError::Malformed {
                    message: "params must be a JSON object".to_string(),
                });
            }
            Ok(Envelope::Request(request))
        } else if object.contains_key("ok") {
            let response: Response = serde_json::from_value(value).map_err(malformed)?;
            validate_name("id", &response.id)?;
            response.validate()?;
            Ok(Envelope::Response(response))
        } else if object.contains_key("event") {
            let event: Event = serde_json::from_value(value).map_err(malformed)?;
            validate_name("event", &event.event)?;
            if !event.data.is_object() {
                return Err(IpcError::Malformed {
                    message: "data must be a JSON object".to_string(),
                });
            }
            Ok(Envelope::Event(event))
        } else {
            Err(IpcError::Malformed {
                message: "frame is not a request, response or event".to_string(),
            })
        }
    }

    /// Serializes the envelope as one newline-terminated frame.
    ///
    /// The size limit applies to the JSON payload, matching the TypeScript
    /// implementation (`assertFrameSize` runs before the newline is added).
    pub fn encode(&self) -> Result<String, IpcError> {
        let mut line = serde_json::to_string(self).map_err(|error| IpcError::Malformed {
            message: error.to_string(),
        })?;
        if line.len() > MAX_FRAME_BYTES {
            return Err(IpcError::FrameTooLarge { bytes: line.len() });
        }
        line.push('\n');
        Ok(line)
    }

    #[must_use]
    pub fn kind(&self) -> &'static str {
        match self {
            Envelope::Request(_) => "request",
            Envelope::Response(_) => "response",
            Envelope::Event(_) => "event",
        }
    }
}

impl Serialize for Envelope {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Envelope::Request(request) => request.serialize(serializer),
            Envelope::Response(response) => response.serialize(serializer),
            Envelope::Event(event) => event.serialize(serializer),
        }
    }
}

/// Incremental decoder for newline-delimited frames.
///
/// A socket read is not a frame: callers feed every chunk and handle the
/// complete frames returned. An unterminated trailing frame is never emitted.
#[derive(Debug)]
pub struct LineFramer {
    buffer: Vec<u8>,
    max_frame_bytes: usize,
}

impl LineFramer {
    #[must_use]
    pub fn new(max_frame_bytes: usize) -> Self {
        Self {
            buffer: Vec::new(),
            max_frame_bytes,
        }
    }

    #[must_use]
    pub fn pending(&self) -> &[u8] {
        &self.buffer
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<String>, IpcError> {
        self.buffer.extend_from_slice(chunk);
        let mut frames = Vec::new();
        while let Some(position) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=position).collect();
            let line = &line[..line.len() - 1];
            if line.len() > self.max_frame_bytes {
                self.buffer.clear();
                return Err(IpcError::FrameTooLarge { bytes: line.len() });
            }
            if line.is_empty() {
                continue;
            }
            let text = std::str::from_utf8(line).map_err(|_| IpcError::InvalidUtf8)?;
            frames.push(text.to_owned());
        }
        if self.buffer.len() > self.max_frame_bytes {
            let bytes = self.buffer.len();
            self.buffer.clear();
            return Err(IpcError::FrameTooLarge { bytes });
        }
        Ok(frames)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn request_round_trip() {
        let request = Envelope::Request(Request {
            v: PROTOCOL_VERSION,
            id: "req-1".to_string(),
            method: "engine.status".to_string(),
            params: json!({}),
        });
        let frame = request.encode().unwrap();
        assert!(frame.ends_with('\n'));
        let parsed = Envelope::parse(frame.trim_end()).unwrap();
        assert_eq!(parsed, request);
    }

    #[test]
    fn response_round_trip() {
        let response = Envelope::Response(Response::success("req-1", json!({ "running": true })));
        let frame = response.encode().unwrap();
        assert_eq!(Envelope::parse(frame.trim_end()).unwrap(), response);
    }

    #[test]
    fn rejects_unknown_version_with_id() {
        let error =
            Envelope::parse(r#"{"v":2,"id":"req-9","method":"x","params":{}}"#).unwrap_err();
        match error {
            IpcError::VersionMismatch { version, id } => {
                assert_eq!(version, Some(2));
                assert_eq!(id.as_deref(), Some("req-9"));
            }
            other => panic!("unexpected error: {other}"),
        }
    }

    #[test]
    fn rejects_inconsistent_response() {
        let error =
            Envelope::parse(r#"{"v":1,"id":"a","ok":true,"error":{"code":"X","message":"y"}}"#)
                .unwrap_err();
        assert!(matches!(error, IpcError::Malformed { .. }));
    }

    #[test]
    fn rejects_unknown_fields() {
        let request = Envelope::parse(r#"{"v":1,"id":"a","method":"x","params":{},"extra":true}"#)
            .unwrap_err();
        assert!(matches!(request, IpcError::Malformed { .. }));
        let response =
            Envelope::parse(r#"{"v":1,"id":"a","ok":true,"result":{},"extra":1}"#).unwrap_err();
        assert!(matches!(response, IpcError::Malformed { .. }));
    }

    #[test]
    fn rejects_non_object_params() {
        for params in ["[]", "null", "\"x\"", "1"] {
            let frame = format!(r#"{{"v":1,"id":"a","method":"x","params":{params}}}"#);
            let error = Envelope::parse(&frame).unwrap_err();
            assert!(
                matches!(error, IpcError::Malformed { .. }),
                "params={params}"
            );
        }
    }

    #[test]
    fn missing_params_defaults_to_empty_object() {
        match Envelope::parse(r#"{"v":1,"id":"a","method":"x"}"#).unwrap() {
            Envelope::Request(request) => assert_eq!(request.params, json!({})),
            other => panic!("unexpected envelope: {other:?}"),
        }
    }

    #[test]
    fn bounds_request_names() {
        let long = "x".repeat(MAX_NAME_LENGTH + 1);
        for frame in [
            format!(r#"{{"v":1,"id":"{long}","method":"x","params":{{}}}}"#),
            format!(r#"{{"v":1,"id":"a","method":"{long}","params":{{}}}}"#),
            r#"{"v":1,"id":"","method":"x","params":{}}"#.to_string(),
        ] {
            assert!(
                matches!(
                    Envelope::parse(&frame).unwrap_err(),
                    IpcError::Malformed { .. }
                ),
                "frame should be rejected: {frame}"
            );
        }
    }

    #[test]
    fn name_bounds_count_code_points_like_zod() {
        // "😀" is one code point (two UTF-16 code units). Zod 4 counts code
        // points, so both sides must accept 128 and reject 129 emoji.
        let emoji = "😀";
        let frame = |id: &str| format!(r#"{{"v":1,"id":"{id}","method":"x","params":{{}}}}"#);
        let at_limit = emoji.repeat(MAX_NAME_LENGTH);
        let over_limit = emoji.repeat(MAX_NAME_LENGTH + 1);
        assert!(Envelope::parse(&frame(&at_limit)).is_ok());
        assert!(matches!(
            Envelope::parse(&frame(&over_limit)).unwrap_err(),
            IpcError::Malformed { .. }
        ));
    }

    #[test]
    fn frame_size_excludes_trailing_newline() {
        let build = |json_len: usize| {
            let base = Envelope::Request(Request {
                v: PROTOCOL_VERSION,
                id: "a".to_string(),
                method: "x".to_string(),
                params: json!({ "pad": "" }),
            });
            let base_len = serde_json::to_string(&base).unwrap().len();
            Envelope::Request(Request {
                v: PROTOCOL_VERSION,
                id: "a".to_string(),
                method: "x".to_string(),
                params: json!({ "pad": "p".repeat(json_len - base_len) }),
            })
        };

        // Exactly at the limit is allowed: the newline is not part of the frame.
        let at_limit = build(MAX_FRAME_BYTES);
        let encoded = at_limit.encode().unwrap();
        assert_eq!(encoded.len(), MAX_FRAME_BYTES + 1);
        assert!(Envelope::parse(&encoded[..MAX_FRAME_BYTES]).is_ok());

        // One byte over is rejected.
        let over = build(MAX_FRAME_BYTES + 1);
        assert!(matches!(
            over.encode().unwrap_err(),
            IpcError::FrameTooLarge { .. }
        ));
    }

    #[test]
    fn rejects_oversized_frame() {
        let framer_max = 32;
        let mut framer = LineFramer::new(framer_max);
        let error = framer.push(&[b'a'; 64]).unwrap_err();
        assert!(matches!(error, IpcError::FrameTooLarge { .. }));
    }

    #[test]
    fn framer_reassembles_split_and_batched_frames() {
        let mut framer = LineFramer::new(MAX_FRAME_BYTES);
        assert!(framer.push(br#"{"v":1,"event":"a""#).unwrap().is_empty());
        let frames = framer
            .push(b",\"data\":{}}\n{\"v\":1,\"event\":\"b\"}\n")
            .unwrap();
        assert_eq!(
            frames,
            vec![
                r#"{"v":1,"event":"a","data":{}}"#.to_string(),
                r#"{"v":1,"event":"b"}"#.to_string()
            ]
        );
        assert!(framer.pending().is_empty());
    }

    #[test]
    fn framer_keeps_unterminated_tail() {
        let mut framer = LineFramer::new(MAX_FRAME_BYTES);
        assert!(framer.push(b"partial").unwrap().is_empty());
        assert_eq!(framer.pending(), b"partial");
    }
}
