//! An error as one line of a program shows it.

use std::error::Error;

use super::escaped::escaped_of;

#[cfg(test)]
mod tests;

/// `error` as one line shows it.
///
/// Its message alone, each character that would break the line or act on a terminal written as
/// [`escaped_of`](crate::escaped_of) writes it. `"` and `\` stay as they are, so a message whose text
/// is escaped already, a failure's among them (spec 7.7), is given back as it is.
///
/// It is a line of its own: a log that puts it in a field, quoted or JSON, encodes it as that format
/// asks, as it does any text, since a `"` in it closes a quoted field.
#[must_use]
pub fn error_line_of(error: &dyn Error) -> String {
    let message = error.to_string();
    let mut line = String::with_capacity(message.len());

    for piece in message.split_inclusive(['"', '\\']) {
        let mut characters = piece.chars();

        match characters.next_back() {
            Some(kept @ ('"' | '\\')) => {
                line.push_str(&escaped_of(characters.as_str()));
                line.push(kept);
            }
            _ => line.push_str(&escaped_of(piece)),
        }
    }

    line
}
