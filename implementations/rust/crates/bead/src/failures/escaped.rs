//! A peer's text as one line of a message holds it (spec 7.7).

use core::fmt;
use std::borrow::Cow;

/// `text` escaped as a failure's message writes its detail (spec 7.7).
///
/// It is written as a JSON writer writes a string between its quotation marks, with U+007F to
/// U+009F, U+2028 to U+202E and U+2066 to U+2069 written as `\u` and four lower-case hexadecimal
/// digits too. Between quotation marks, it reads back as a JSON string's body. It is borrowed when
/// nothing in it is escaped.
#[must_use]
pub fn escaped_of(text: &str) -> Cow<'_, str> {
    if !text.chars().any(|character| escape_of(character).is_some()) {
        return Cow::Borrowed(text);
    }

    let mut escaped = String::with_capacity(text.len());

    // a String takes every write
    write_escaped(&mut escaped, text).ok();

    Cow::Owned(escaped)
}

// how a character is escaped
#[derive(Clone, Copy)]
enum Escape {
    Short(&'static str),
    Unicode(u32),
}

// the escape of `character`, none when it is written as it is
fn escape_of(character: char) -> Option<Escape> {
    match character {
        '"' => Some(Escape::Short("\\\"")),
        '\\' => Some(Escape::Short("\\\\")),
        '\u{8}' => Some(Escape::Short("\\b")),
        '\t' => Some(Escape::Short("\\t")),
        '\n' => Some(Escape::Short("\\n")),
        '\u{c}' => Some(Escape::Short("\\f")),
        '\r' => Some(Escape::Short("\\r")),
        '\u{0}'..='\u{1f}'
        | '\u{7f}'..='\u{9f}'
        | '\u{2028}'..='\u{202e}'
        | '\u{2066}'..='\u{2069}' => Some(Escape::Unicode(u32::from(character))),
        _ => None,
    }
}

/// Writes `text` as [`escaped_of`] gives it, each run before an escape in one write.
pub(crate) fn write_escaped<W: fmt::Write>(writer: &mut W, text: &str) -> fmt::Result {
    for piece in text.split_inclusive(|character| escape_of(character).is_some()) {
        let mut characters = piece.chars();

        match characters.next_back().and_then(escape_of) {
            Some(escape) => {
                writer.write_str(characters.as_str())?;

                match escape {
                    Escape::Short(short) => writer.write_str(short)?,
                    Escape::Unicode(code) => write!(writer, "\\u{code:04x}")?,
                }
            }
            None => writer.write_str(piece)?,
        }
    }

    Ok(())
}
