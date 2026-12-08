//! Local hands-free wake-word listener for NUMA.
//!
//! Windows' installed System.Speech recognizer listens locally and reports
//! recognized phrases to PONI. Only phrases containing "hey numa" are acted
//! on; the audio is not sent to Deepgram or any model while idle.

use crate::events::{AppEvent, EventSink};
use std::io::{BufRead, BufReader};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const SCRIPT: &str = r#"
try {
  Add-Type -AssemblyName System.Speech
  $r = New-Object System.Speech.Recognition.SpeechRecognitionEngine
  $r.SetInputToDefaultAudioDevice()
  # Do not run dictation while idle. Dictation turns background noise into
  # arbitrary text, which is not a reliable wake-word detector.
  $wakeChoices = New-Object System.Speech.Recognition.Choices
  foreach ($phrase in @(
    "hey numa", "hey numah", "hey nooma", "hey new ma", "hey n numa",
    "he pneuma", "hey pneuma"
  )) { $wakeChoices.Add($phrase) }
  $wakeBuilder = New-Object System.Speech.Recognition.GrammarBuilder
  $wakeBuilder.Append($wakeChoices)
  $wakeGrammar = New-Object System.Speech.Recognition.Grammar($wakeBuilder)
  $r.LoadGrammar($wakeGrammar)
  [Console]::Out.WriteLine("__NUMA_WAKE_READY__")
  [Console]::Out.Flush()
  # Confidence gating keeps TV/audio bleed from opening NUMA. The value is
  # configurable for a different microphone/accent without rebuilding.
  $confidence = 0.68
  if ($env:NUMA_WAKE_CONFIDENCE -and [double]::TryParse($env:NUMA_WAKE_CONFIDENCE, [ref]$parsed)) {
    $confidence = $parsed
  }
  while ($true) {
    $x = $r.Recognize()
    if ($x -and $x.Text) {
      # Every recognition is reported with its confidence and the live
      # threshold, so a misfiring microphone can be tuned from the log alone.
      $diag = "__NUMA_WAKE_DIAG__ {0}|{1}|{2}" -f $x.Text, [math]::Round($x.Confidence, 3), $confidence
      [Console]::Out.WriteLine($diag)
      [Console]::Out.Flush()
      if ($x.Confidence -ge $confidence) {
       [Console]::Out.WriteLine($x.Text)
       [Console]::Out.Flush()
        # Poni records and sends the follow-up command to Deepgram. Do not run
       # SAPI dictation here: it produces unreliable background transcriptions.
       $r.UnloadGrammar($wakeGrammar)
        # Poni owns follow-up capture; this only prevents an immediate
        # re-trigger on the same breath.
        Start-Sleep -Milliseconds 250
       $r.LoadGrammar($wakeGrammar)
      }
    }
  }
} catch {
  [Console]::Out.WriteLine("__NUMA_WAKE_ERROR__ $($_.Exception.Message)")
  [Console]::Out.Flush()
}
"#;

/// How long a bare "hey numa" keeps listening for a command. The recognizer
/// only reports a phrase after the speaker pauses, so "…hey numa" and the
/// command that follows it almost always arrive as two separate lines.
pub const FOLLOW_UP: Duration = Duration::from_secs(3);
/// The same window in seconds, for the UI's own expiry.
pub const FOLLOW_UP_SECS: f64 = 3.0;

/// How long a voice turn records the command itself. Three seconds cut
/// sentences like "open youtube music and play ..." in half; eight seconds
/// covers a full spoken command with a breath at either end.
pub const TURN_SECS: f64 = 8.0;

/// Pronunciation variants the local recognizer returns for "Numa". Every
/// entry contains "numa"-like sounds; loose aliases that did not ("he now",
/// "hey now") were removed because TV speech and song lyrics triggered them.
const WAKE_PHRASES: [&str; 7] = [
    "hey numa",
    "hey numah",
    "hey nooma",
    "hey new ma",
    "hey n numa",
    // This user's enrollment recording is consistently heard as "he pneuma".
    "he pneuma",
    "hey pneuma",
];

/// After a wake fires, further wake lines inside this window are echo or a
/// re-recognition of the same utterance (NUMA's own speaker included), so
/// they are logged and dropped instead of ducking the audio again.
const WAKE_COOLDOWN: Duration = Duration::from_secs(3);

/// One line from the recognizer, already resolved against the wake word.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Line {
    /// The wake word was heard, with the words after it if there were any.
    Wake(Option<String>),
    /// A command heard inside the follow-up window, with no wake word.
    FollowUp(String),
    /// Not for NUMA.
    Ignore,
}

/// Lowercase, punctuation-flattened text, used only for matching the wake
/// word: the recognizer punctuates freely ("Hey, Numa.").
fn normalize(text: &str) -> String {
    text.trim()
        .to_lowercase()
        .replace(['-', ',', '.', '?', '!'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Decide what a single recognized line means.
///
/// `raw` is the untouched line: a follow-up command is passed on as spoken,
/// because stripping punctuation out of "what's 2+2" would change the request.
fn classify(normalized: &str, raw: &str, follow_up_open: bool) -> Line {
    // Longest phrase first: "hey numah" contains "hey numa", and a prefix
    // match would hand the leftover "h" to the model as a command.
    let wake = WAKE_PHRASES
        .iter()
        .filter_map(|phrase| normalized.find(*phrase).map(|index| (*phrase, index)))
        .max_by_key(|(phrase, _)| phrase.len());
    if let Some((phrase, index)) = wake {
        let rest = &normalized[index + phrase.len()..];
        // A word glued onto the wake word ("hey numaa") is not a wake word.
        if rest.is_empty() || rest.starts_with(' ') {
            let command = rest.trim();
            return if command.is_empty() {
                Line::Wake(None)
            } else {
                Line::Wake(Some(command.to_owned()))
            };
        }
    }
    let command = raw.trim();
    if follow_up_open && !command.is_empty() {
        return Line::FollowUp(command.to_owned());
    }
    Line::Ignore
}

pub struct WakeListener {
    stop: Arc<AtomicBool>,
    muted: Arc<AtomicBool>,
    child: Arc<Mutex<Option<Child>>>,
    thread: Option<JoinHandle<()>>,
}

pub fn start(sink: EventSink) -> Result<WakeListener, String> {
    if std::env::var_os("NUMA_TEST_WAKE").is_some() {
        let test_sink = sink.clone();
        std::thread::Builder::new()
            .name("numa-wake-test".into())
            .spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(700));
                test_sink.send(AppEvent::NumaWake);
                test_sink.send(AppEvent::NumaTranscript("open spotify".into()));
            })
            .map_err(|e| format!("can't start wake test ({e})"))?;
    }
    let child = Arc::new(Mutex::new(None));
    let stop = Arc::new(AtomicBool::new(false));
    let muted = Arc::new(AtomicBool::new(false));
    let thread_stop = stop.clone();
    let thread_muted = muted.clone();
    let thread_child = child.clone();
    let thread = std::thread::Builder::new()
        .name("numa-wake".into())
        .spawn(move || {
            // A machine with no microphone makes the recognizer exit at once.
            // Retrying once a second then floods the log and burns CPU, so a
            // listener that dies young backs off instead.
            let mut backoff = Duration::from_secs(1);
            while !thread_stop.load(Ordering::Relaxed) {
                if thread_muted.load(Ordering::Relaxed) {
                    std::thread::sleep(std::time::Duration::from_millis(200));
                    continue;
                }
                let started_at = Instant::now();
                let spawned = Command::new("powershell.exe")
                    .args([
                        "-NoProfile",
                        "-NonInteractive",
                        "-WindowStyle",
                        "Hidden",
                        "-Command",
                        SCRIPT,
                    ])
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .creation_flags(0x0800_0000)
                    .spawn();
                let Ok(mut process) = spawned else {
                    sink.send(AppEvent::Log(
                        "NUMA wake listener failed to start; retrying".into(),
                    ));
                    std::thread::sleep(std::time::Duration::from_secs(1));
                    continue;
                };
                let Some(stdout) = process.stdout.take() else {
                    sink.send(AppEvent::Log(
                        "NUMA wake listener produced no output; retrying".into(),
                    ));
                    let _ = process.kill();
                    let _ = process.wait();
                    std::thread::sleep(std::time::Duration::from_secs(1));
                    continue;
                };
                if let Ok(mut current) = thread_child.lock() {
                    *current = Some(process);
                }
                // Open while a wake word is waiting for its command. The
                // recognizer gives one phrase per pause, so "hey numa" alone
                // has to keep listening for the sentence that follows it.
                let mut follow_up_until: Option<Instant> = None;
                let mut last_wake_at: Option<Instant> = None;
                for line in BufReader::new(stdout).lines() {
                    if thread_stop.load(Ordering::Relaxed) {
                        break;
                    }
                    let Ok(text) = line else { break };
                    if let Some(error) = text.strip_prefix("__NUMA_WAKE_ERROR__ ") {
                        sink.send(AppEvent::Log(format!("NUMA wake listener error: {error}")));
                        break;
                    }
                    // Every recognition arrives here with its confidence and
                    // the live threshold: the tuning loop for false positives.
                    if let Some(diag) = text.strip_prefix("__NUMA_WAKE_DIAG__ ") {
                        sink.send(AppEvent::Log(format!("NUMA wake heard {diag}")));
                        continue;
                    }
                    if text.trim() == "__NUMA_WAKE_READY__" {
                        sink.send(AppEvent::Log(
                            "NUMA wake listener ready; microphone attached".into(),
                        ));
                        continue;
                    }
                    let normalized = normalize(&text);
                    if normalized.is_empty() {
                        continue;
                    }
                    sink.send(AppEvent::Log(format!("NUMA wake recognized: {text}")));
                    if thread_muted.load(Ordering::Relaxed) {
                        continue;
                    }
                    let open = follow_up_until
                        .map(|until| Instant::now() < until)
                        .unwrap_or(false);
                    match classify(&normalized, &text, open) {
                        Line::Wake(Some(command)) => {
                            let repeated = last_wake_at
                                .map(|at| at.elapsed() < WAKE_COOLDOWN)
                                .unwrap_or(false);
                            if repeated {
                                sink.send(AppEvent::Log(
                                    "NUMA wake: repeated phrase inside cooldown; ignored".into(),
                                ));
                                continue;
                            }
                            last_wake_at = Some(Instant::now());
                            follow_up_until = None;
                            sink.send(AppEvent::NumaWake);
                            sink.send(AppEvent::NumaTranscript(command));
                        }
                        Line::Wake(None) => {
                            let repeated = last_wake_at
                                .map(|at| at.elapsed() < WAKE_COOLDOWN)
                                .unwrap_or(false);
                            if repeated {
                                sink.send(AppEvent::Log(
                                    "NUMA wake: repeated phrase inside cooldown; ignored".into(),
                                ));
                                continue;
                            }
                            last_wake_at = Some(Instant::now());
                            follow_up_until = Some(Instant::now() + FOLLOW_UP);
                            sink.send(AppEvent::NumaWake);
                        }
                        Line::FollowUp(command) => {
                            follow_up_until = None;
                            sink.send(AppEvent::NumaTranscript(command));
                        }
                        Line::Ignore => {}
                    }
                }
                if let Ok(mut current) = thread_child.lock() {
                    if let Some(mut process) = current.take() {
                        let _ = process.kill();
                        let _ = process.wait();
                    }
                }
                if !thread_stop.load(Ordering::Relaxed) && !thread_muted.load(Ordering::Relaxed) {
                    let lived = started_at.elapsed();
                    if lived < Duration::from_secs(5) {
                        sink.send(AppEvent::Log(format!(
                            "NUMA wake listener: no microphone available; retrying in {}s",
                            backoff.as_secs()
                        )));
                        backoff =
                            (backoff * 2).clamp(Duration::from_secs(1), Duration::from_secs(30));
                    } else {
                        sink.send(AppEvent::Log("NUMA wake listener restarted".into()));
                        backoff = Duration::from_secs(1);
                    }
                    std::thread::sleep(backoff);
                }
            }
        })
        .map_err(|e| format!("can't start wake listener thread ({e})"))?;
    Ok(WakeListener {
        stop,
        muted,
        child,
        thread: Some(thread),
    })
}

impl WakeListener {
    pub fn set_muted(&self, muted: bool) {
        self.muted.store(muted, Ordering::Relaxed);
        if muted {
            if let Ok(mut child) = self.child.lock() {
                if let Some(child) = child.as_mut() {
                    let _ = child.kill();
                }
            }
        }
    }
}

impl Drop for WakeListener {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Ok(mut child) = self.child.lock() {
            if let Some(child) = child.as_mut() {
                let _ = child.kill();
            }
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hear(text: &str, follow_up_open: bool) -> Line {
        classify(&normalize(text), text, follow_up_open)
    }

    #[test]
    fn a_bare_wake_word_opens_the_window() {
        assert_eq!(hear("Hey, Numa.", false), Line::Wake(None));
        assert_eq!(hear("hey numa", false), Line::Wake(None));
    }

    #[test]
    fn a_wake_word_with_its_command_keeps_the_command() {
        assert_eq!(
            hear("Hey Numa, open Spotify", false),
            Line::Wake(Some("open spotify".into()))
        );
    }

    #[test]
    fn pronunciation_variants_still_wake() {
        assert_eq!(
            hear("hey nooma play jazz", false),
            Line::Wake(Some("play jazz".into()))
        );
        assert_eq!(hear("hey numah", false), Line::Wake(None));
        assert_eq!(hear("he pneuma", false), Line::Wake(None));
        assert_eq!(
            hear("he pneuma play music", false),
            Line::Wake(Some("play music".into()))
        );
    }

    #[test]
    fn loose_aliases_without_numa_are_not_wake_words() {
        // "he now" / "hey now" matched TV speech and song lyrics.
        assert_eq!(hear("he now", false), Line::Ignore);
        assert_eq!(hear("hey now", false), Line::Ignore);
        assert_eq!(hear("hey now open spotify", false), Line::Ignore);
    }

    #[test]
    fn the_command_after_a_bare_wake_is_no_longer_dropped() {
        assert_eq!(
            hear("open spotify", true),
            Line::FollowUp("open spotify".into())
        );
    }

    #[test]
    fn the_window_closes_again() {
        assert_eq!(hear("open spotify", false), Line::Ignore);
    }

    #[test]
    fn a_word_glued_to_the_wake_word_is_not_a_command() {
        // "hey numah" must not leave "h" behind as a request.
        assert_eq!(hear("hey numaa", false), Line::Ignore);
        assert_eq!(
            hear("hey numah please", false),
            Line::Wake(Some("please".into()))
        );
    }

    #[test]
    fn a_follow_up_keeps_what_the_speaker_actually_said() {
        assert_eq!(
            hear("What's 2+2?", true),
            Line::FollowUp("What's 2+2?".into())
        );
    }

    #[test]
    fn the_window_is_seconds_not_minutes() {
        assert_eq!(FOLLOW_UP_SECS, FOLLOW_UP.as_secs_f64());
        assert!((1.0..=5.0).contains(&FOLLOW_UP_SECS));
    }
}
