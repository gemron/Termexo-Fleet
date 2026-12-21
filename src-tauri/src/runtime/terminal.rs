use super::*;
use tokio::sync::OwnedMutexGuard;

/// A reused terminal can contain answers to several earlier tasks. Its
/// scrollback is bounded, so a long answer may have scrolled past the header.
pub(super) fn current_turn<'a>(screen: &'a str, id: &str) -> &'a str {
    screen
        .rsplit_once(&format!("task_id: {id}"))
        .map_or(screen, |(_, turn)| turn)
}

pub(super) fn codex_answer(screen: &str) -> Option<String> {
    let lines: Vec<_> = screen.lines().map(str::trim_end).collect();
    let end = lines.iter().rposition(|line| {
        let line = line.trim_start_matches([' ', '─']);
        line.starts_with('›') || line.starts_with("Worked for ") || line.starts_with("Worked for:")
    })?;
    let start = lines[..end]
        .iter()
        .rposition(|line| line.starts_with("• "))?;
    // A new user prompt after the last bullet makes that bullet historical.
    if lines[start..end]
        .iter()
        .any(|line| line.trim_start().starts_with('›') || line.contains("esc to interrupt"))
    {
        return None;
    }
    let finish = lines[start..end]
        .iter()
        .position(|line| {
            let line = line.trim_start_matches([' ', '─']);
            line.starts_with("Worked for ") || line.starts_with("Worked for:")
        })
        .map_or(end, |offset| start + offset);
    let text = lines[start..finish].join("\n");
    let text = text.trim_start_matches("• ").trim();
    (!text.is_empty() && !text.contains("[Task Instructions]")).then(|| text.to_owned())
}

type TerminalKey = (String, String);
type InputGate = Arc<Mutex<()>>;

#[derive(Default)]
pub(super) struct InputLocks(Mutex<HashMap<TerminalKey, InputGate>>);

impl InputLocks {
    // Never queue an old keystroke for a new prompt. An unrelated terminal,
    // including one on the same machine, can still be used independently.
    pub(super) async fn acquire(
        &self,
        node: &str,
        terminal: &str,
    ) -> Result<OwnedMutexGuard<()>, String> {
        let mut inputs = self.0.lock().await;
        inputs.retain(|_, lock| Arc::strong_count(lock) > 1);
        inputs
            .entry((node.to_owned(), terminal.to_owned()))
            .or_default()
            .clone()
            .try_lock_owned()
            .map_err(|_| "此终端正在接收输入，请稍后核对".to_owned())
    }
}

fn paste_text(text: &str) -> Result<String, String> {
    let mut body = text.replace("\r\n", "\n").replace('\r', "\n");
    body.retain(|c| !c.is_control() || matches!(c, '\n' | '\t'));
    if body.trim().is_empty() {
        return Err("请输入有效内容".into());
    }
    let paste = format!("\x1b[200~{body}\x1b[201~");
    if paste.encode_utf16().count() > 65_536 {
        return Err("输入超出 Termexo 终端长度限制，请缩短后再发送".into());
    }
    Ok(paste)
}

pub(super) async fn send_prompt(
    client: &TermexoMcpClient,
    terminal: &TermexoTerminalSummary,
    text: &str,
) -> Result<(), String> {
    // A single PTY write containing both pasted text and CR can leave the
    // prompt in the editor. Keep the submit key separate, as Termexo does.
    let paste = paste_text(text)?;
    client
        .terminal_write(&terminal.id, &paste, false)
        .await
        .map_err(|e| e.to_string())?;
    let large = text.contains(['\r', '\n']) || text.chars().count() >= 500;
    tokio::time::sleep(Duration::from_millis(if large { 1_000 } else { 180 })).await;
    let live = client
        .terminal_list(Some(&terminal.workspace_id))
        .await
        .map_err(|e| format!("文字已写入，未发送回车，请先核对终端。{e}"))?;
    let ready = live.iter().any(|current| {
        current.id == terminal.id
            && current.live
            && current.workspace_id == terminal.workspace_id
            && current.agent_type == terminal.agent_type
            && !matches!(
                current.status.as_str(),
                "WAITING_APPROVAL" | "FAILED" | "DISCONNECTED" | "STOPPED"
            )
    });
    if !ready {
        return Err("文字已写入，终端状态发生变化，未发送回车。请先检查终端输入".into());
    }
    client
        .terminal_write(&terminal.id, "\r", false)
        .await
        .map_err(|e| format!("文字已写入，但无法确认提交结果。请先查看终端，避免重复发送。{e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_overlapping_inputs_for_the_same_terminal_are_blocked() {
        let inputs = InputLocks::default();
        let writing = inputs.acquire("one", "terminal").await.unwrap();
        assert!(inputs.acquire("one", "terminal").await.is_err());
        assert!(inputs.acquire("two", "terminal").await.is_ok());
        assert!(inputs.acquire("one", "another").await.is_ok());
        drop(writing);
        assert!(inputs.acquire("one", "terminal").await.is_ok());
    }

    #[test]
    fn pasted_text_cannot_close_the_paste_or_inject_keys() {
        assert_eq!(
            paste_text("one\r\ntwo\x1b[201~\rthree\x03").unwrap(),
            "\x1b[200~one\ntwo[201~\nthree\x1b[201~"
        );
        assert!(paste_text("\x03\x04").is_err());
        assert!(paste_text(&"a".repeat(65_536)).is_err());
    }
}
