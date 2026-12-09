//! NUMA's bridge from a finished WAV to the local NUMA Gateway (port 8900).
//!
//! The gateway owns speech-to-text, the OpenCode coding lane and text-to-speech.
//! Poni only records, ships bytes and draws whatever comes back. Nothing here
//! talks to the retired `numa-core.mjs` edge on 8899.

use crate::events::{AppEvent, EventSink};
use std::path::PathBuf;
#[cfg(target_os = "windows")]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(target_os = "windows")]
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

const GATEWAY_TRANSCRIBE: &str = "http://127.0.0.1:8900/v1/audio";
const GATEWAY_ASK: &str = "http://127.0.0.1:8900/v1/ask";
const GATEWAY_INTERRUPT: &str = "http://127.0.0.1:8900/v1/interrupt";
const GATEWAY_SPEECH: &str = "http://127.0.0.1:8900/v1/speech";

/// Largest clip accepted from the gateway (about eleven minutes of 24 kHz mono PCM).
const MAX_SPEECH_BYTES: u64 = 32 * 1024 * 1024;

#[cfg(target_os = "windows")]
struct CurrentSpeech {
    _audio: Arc<Vec<u8>>,
    stop: Arc<AtomicBool>,
}

#[cfg(target_os = "windows")]
static CURRENT_SPEECH: OnceLock<Mutex<Option<CurrentSpeech>>> = OnceLock::new();

#[cfg(target_os = "windows")]
static SPEECH_GENERATION: AtomicU64 = AtomicU64::new(0);

#[cfg(target_os = "windows")]
fn current_speech() -> &'static Mutex<Option<CurrentSpeech>> {
    CURRENT_SPEECH.get_or_init(|| Mutex::new(None))
}

/// Speak a NUMA response using the WAV returned by the gateway. The audio
/// arrives as bytes and is played straight from memory, so nothing is written
/// to disk. The Deepgram key stays in the gateway.
#[cfg(target_os = "windows")]
pub fn speak(text: String, sink: crate::events::EventSink) {
    if text.trim().is_empty() {
        return;
    }
    std::thread::Builder::new()
        .name("numa-speech".into())
        .spawn(move || {
            crate::pinfo!("numa speech: requesting audio from gateway");
            let generation = SPEECH_GENERATION.load(Ordering::Acquire);
            let result = (|| {
                let client = crate::services::http::Client::new("OyenzaStudio/NUMA")
                    .map_err(|e| e.to_string())?;
                // Synthesize one sentence at a time. The first useful sentence
                // starts quickly, long replies remain interruptible, and the
                // user never waits for an 80-second monolithic WAV.
                for chunk in speech_chunks(&text) {
                    if SPEECH_GENERATION.load(Ordering::Acquire) != generation {
                        break;
                    }
                    let body = serde_json::json!({ "input": chunk });
                    let (status, audio) = client
                        .send_for_bytes(
                            crate::services::http::Method::Post,
                            GATEWAY_SPEECH,
                            &[("Accept", "audio/wav")],
                            Some(&body.to_string()),
                            Duration::from_secs(120),
                            MAX_SPEECH_BYTES,
                        )
                        .map_err(|e| e.to_string())?;
                    if !(200..300).contains(&status) {
                        let detail = String::from_utf8_lossy(&audio).trim().to_owned();
                        return Err(format!("NUMA speech returned HTTP {status}: {detail}"));
                    }
                    crate::pinfo!("numa speech: playing {} bytes from memory", audio.len());
                    play_wav_memory(Arc::new(audio), generation)?;
                }
                Ok(())
            })();
            if let Err(error) = result {
                crate::pwarn!("numa speech failed: {error}");
            }
            sink.send(crate::events::AppEvent::NumaSpeechEnded);
        })
        .ok();
}

/// Stop the currently playing NUMA response. This is called by the UI thread
/// when a fresh wake arrives, so barge-in does not wait for the old WAV.
#[cfg(target_os = "windows")]
pub fn stop_speech() {
    SPEECH_GENERATION.fetch_add(1, Ordering::AcqRel);
    stop_current_audio();
}

#[cfg(target_os = "windows")]
fn stop_current_audio() {
    use windows::Win32::Media::Audio::{PlaySoundW, SND_PURGE};
    if let Ok(mut current) = current_speech().lock() {
        if let Some(playback) = current.take() {
            playback.stop.store(true, Ordering::Release);
            let _ = unsafe { PlaySoundW(windows::core::PCWSTR::null(), None, SND_PURGE) };
        }
    }
}

/// Plays a WAV held in memory asynchronously. The audio buffer is retained in
/// `CURRENT_SPEECH` until playback ends, while `stop_speech` purges it from a
/// different thread. This makes interruption real rather than a UI-only state.
#[cfg(target_os = "windows")]
fn play_wav_memory(audio: Arc<Vec<u8>>, generation: u64) -> Result<(), String> {
    use windows::Win32::Media::Audio::{PlaySoundW, SND_ASYNC, SND_MEMORY, SND_NODEFAULT};
    if audio.len() < 44 {
        return Err("NUMA speech returned too little audio".into());
    }
    if SPEECH_GENERATION.load(Ordering::Acquire) != generation {
        return Ok(());
    }
    stop_current_audio();
    let stop = Arc::new(AtomicBool::new(false));
    if let Ok(mut current) = current_speech().lock() {
        *current = Some(CurrentSpeech {
            _audio: audio.clone(),
            stop: stop.clone(),
        });
    }
    let ok = unsafe {
        PlaySoundW(
            windows::core::PCWSTR(audio.as_ptr() as *const u16),
            None,
            SND_MEMORY | SND_NODEFAULT | SND_ASYNC,
        )
    };
    if !ok.as_bool() {
        stop_speech();
        return Err("Windows audio playback failed".into());
    }
    let duration = wav_duration(&audio).unwrap_or(Duration::from_secs(120));
    let deadline = std::time::Instant::now() + duration + Duration::from_millis(250);
    while !stop.load(Ordering::Acquire) && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(25));
    }
    if stop.load(Ordering::Acquire) {
        return Ok(());
    }
    if let Ok(mut current) = current_speech().lock() {
        current.take();
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn speech_chunks(text: &str) -> Vec<String> {
    let mut chunks = Vec::new();
    let mut start = 0;
    for (index, character) in text.char_indices() {
        if matches!(character, '.' | '!' | '?' | '。' | '！' | '？') {
            let end = index + character.len_utf8();
            let chunk = text[start..end].trim();
            if !chunk.is_empty() {
                chunks.push(chunk.to_owned());
            }
            start = end;
        }
    }
    let tail = text[start..].trim();
    if !tail.is_empty() {
        chunks.push(tail.to_owned());
    }
    if chunks.is_empty() {
        vec![text.trim().to_owned()]
    } else {
        chunks
    }
}

#[cfg(target_os = "windows")]
fn wav_duration(wav: &[u8]) -> Option<Duration> {
    if &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return None;
    }
    let mut pos = 12;
    let mut byte_rate = None;
    let mut data_len = None;
    while pos + 8 <= wav.len() {
        let size = u32::from_le_bytes(wav[pos + 4..pos + 8].try_into().ok()?) as usize;
        let end = pos.checked_add(8)?.checked_add(size)?;
        if end > wav.len() {
            return None;
        }
        match &wav[pos..pos + 4] {
            b"fmt " if size >= 12 => {
                byte_rate = Some(u32::from_le_bytes(wav[pos + 12..pos + 16].try_into().ok()?))
            }
            b"data" => data_len = Some(size as u64),
            _ => {}
        }
        pos = end + (size & 1);
    }
    let seconds = data_len? as f64 / byte_rate? as f64;
    Some(Duration::from_secs_f64(seconds.clamp(0.0, 600.0)))
}

#[cfg(not(target_os = "windows"))]
pub fn speak(_text: String) {}

#[cfg(not(target_os = "windows"))]
pub fn stop_speech() {}

pub fn transcribe(path: PathBuf, sink: EventSink) {
    std::thread::Builder::new()
        .name("numa-transcribe".into())
        .spawn(move || {
            crate::pinfo!("numa transcription: sending recording to gateway");
            let result = (|| {
                let bytes =
                    std::fs::read(&path).map_err(|e| format!("can't read recording ({e})"))?;
                let client = crate::services::http::Client::new("OyenzaStudio/NUMA")
                    .map_err(|e| e.to_string())?;
                let response = client
                    .post_bytes(
                        GATEWAY_TRANSCRIBE,
                        // Content-Type travels on the body itself (audio/wav);
                        // WinRT rejects a Content-Type on the request headers.
                        &[("Accept", "application/json")],
                        &bytes,
                        "audio/wav",
                        Duration::from_secs(30),
                    )
                    .map_err(|e| e.to_string())?;
                if !(200..300).contains(&response.status) {
                    let detail = serde_json::from_str::<serde_json::Value>(&response.body)
                        .ok()
                        .and_then(|json| {
                            json.get("error")
                                .and_then(serde_json::Value::as_str)
                                .map(str::to_owned)
                        })
                        .unwrap_or_else(|| response.body.clone());
                    return Err(format!(
                        "NUMA gateway returned HTTP {}: {detail}",
                        response.status
                    ));
                }
                let json: serde_json::Value = serde_json::from_str(&response.body)
                    .map_err(|e| format!("invalid gateway response ({e})"))?;
                // An empty transcript is a real answer, not a transport error:
                // the gateway already retried once. Poni decides what to say.
                let text = json
                    .get("text")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .map(str::to_owned)
                    .ok_or_else(|| "NUMA gateway returned no text field".to_string())?;
                let confidence = json
                    .get("confidence")
                    .and_then(serde_json::Value::as_f64)
                    .unwrap_or(0.0);
                crate::pinfo!("numa transcript received (confidence {confidence:.2}): {text}");
                Ok(text)
            })();
            let _ = std::fs::remove_file(path);
            if let Err(error) = &result {
                crate::pwarn!("numa transcription failed: {error}");
            }
            sink.send(match result {
                Ok(text) => AppEvent::NumaTranscript(text),
                Err(error) => AppEvent::NumaFailed(format!("transcription: {error}")),
            });
        })
        .ok();
}

/// The gateway's approval endpoints, under the executions root.
const GATEWAY_EXECUTIONS: &str = "http://127.0.0.1:8900/v1/executions";

/// Answer a gateway run that asked for permission: `approve` grants it,
/// otherwise it is cancelled. The event stream confirms the new state, so
/// this only reports transport trouble; the UI never waits on the answer.
pub fn decide(id: String, approve: bool) {
    let what = if approve { "approved" } else { "cancelled" };
    std::thread::Builder::new()
        .name("numa-decide".into())
        .spawn(move || {
            let url = format!(
                "{GATEWAY_EXECUTIONS}/{id}/{}",
                if approve { "approve" } else { "cancel" }
            );
            let result = (|| {
                let client = crate::services::http::Client::new("OyenzaStudio/NUMA")
                    .map_err(|e| e.to_string())?;
                let response = client
                    .send(
                        crate::services::http::Method::Post,
                        &url,
                        &[("Accept", "application/json")],
                        None,
                        Duration::from_secs(15),
                    )
                    .map_err(|e| e.to_string())?;
                if (200..300).contains(&response.status) {
                    Ok(())
                } else {
                    Err(format!(
                        "NUMA gateway returned HTTP {}: {}",
                        response.status,
                        response.body.trim()
                    ))
                }
            })();
            match result {
                Ok(()) => crate::pinfo!("numa: execution {id} {what}"),
                Err(error) => crate::pwarn!("numa {what} failed: {error}"),
            }
        })
        .ok();
}

/// Ask the gateway to carry out a request. Coding work runs in an OpenCode
/// session behind the gateway, so the budget has to cover real tool loops
/// rather than a single completion.
pub fn ask(text: String, sink: EventSink) {
    std::thread::Builder::new()
        .name("numa-action".into())
        .spawn(move || {
            let result = (|| {
                let body = serde_json::json!({ "text": text });
                let client = crate::services::http::Client::new("OyenzaStudio/NUMA")
                    .map_err(|e| e.to_string())?;
                let response = client
                    .send(
                        crate::services::http::Method::Post,
                        GATEWAY_ASK,
                        &[("Accept", "application/json")],
                        Some(&body.to_string()),
                        Duration::from_secs(300),
                    )
                    .map_err(|e| e.to_string())?;
                if !(200..300).contains(&response.status) {
                    let detail = serde_json::from_str::<serde_json::Value>(&response.body)
                        .ok()
                        .and_then(|json| {
                            json.get("error")
                                .and_then(serde_json::Value::as_str)
                                .map(str::to_owned)
                        })
                        .unwrap_or_else(|| response.body.clone());
                    return Err(format!(
                        "NUMA gateway returned HTTP {}: {detail}",
                        response.status
                    ));
                }
                let json: serde_json::Value = serde_json::from_str(&response.body)
                    .map_err(|e| format!("invalid gateway response ({e})"))?;
                let reply = json
                    .get("reply")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(|| "NUMA gateway returned no reply".to_string())?;
                Ok((reply, point_from(&json)))
            })();
            match result {
                Ok((reply, point)) => {
                    // The ring goes up first, then the words: the user sees
                    // where before they hear why.
                    if let Some(point) = point {
                        sink.send(AppEvent::NumaPoint(point));
                    }
                    sink.send(AppEvent::NumaResponse(reply));
                }
                Err(error) => sink.send(AppEvent::NumaFailed(error)),
            }
        })
        .ok();
}

/// Read the optional `point` a pointing turn carries, with the frame it came
/// from so the overlay can scale it to the desktop.
fn point_from(json: &serde_json::Value) -> Option<crate::services::pointer::PointTarget> {
    let point = json.get("point")?;
    let frame = json.get("frame");
    let number =
        |value: &serde_json::Value, key: &str| value.get(key).and_then(serde_json::Value::as_f64);
    Some(crate::services::pointer::PointTarget {
        x: number(point, "x")?,
        y: number(point, "y")?,
        width: number(point, "width").unwrap_or(1.0),
        height: number(point, "height").unwrap_or(1.0),
        label: point
            .get("label")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("there")
            .to_owned(),
        frame_width: frame.and_then(|f| number(f, "width")).unwrap_or(0.0),
        frame_height: frame.and_then(|f| number(f, "height")).unwrap_or(0.0),
    })
}

/// Cancel the active gateway/OpenCode request. The result contains the truthful
/// progress summary that NUMA speaks before reopening the microphone.
pub fn interrupt(sink: EventSink) {
    std::thread::Builder::new()
        .name("numa-interrupt".into())
        .spawn(move || {
            let result = (|| {
                let client = crate::services::http::Client::new("OyenzaStudio/NUMA")
                    .map_err(|e| e.to_string())?;
                let response = client
                    .send(
                        crate::services::http::Method::Post,
                        GATEWAY_INTERRUPT,
                        &[("Accept", "application/json")],
                        None,
                        Duration::from_secs(15),
                    )
                    .map_err(|e| e.to_string())?;
                if !(200..300).contains(&response.status) {
                    return Err(format!(
                        "NUMA gateway returned HTTP {}: {}",
                        response.status,
                        response.body.trim()
                    ));
                }
                let json: serde_json::Value = serde_json::from_str(&response.body)
                    .map_err(|e| format!("invalid interrupt response ({e})"))?;
                json.get("summary")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
                    .ok_or_else(|| "NUMA gateway returned no cancellation summary".into())
            })();
            sink.send(match result {
                Ok(summary) => AppEvent::NumaInterruptResult(summary),
                Err(error) => AppEvent::NumaFailed(error),
            });
        })
        .ok();
}
