//! Order and search of the open vault's list. The text stays in this module's memory and is wiped with the list.

use crate::{MAX_LIST_BYTES, take_secret};
use icu_collator::{
    Collator, CollatorBorrowed, CollatorPreferences,
    options::{CollatorOptions, Strength},
    preferences::CollationNumericOrdering,
};
use icu_locale_core::locale;
use icu_provider_blob::BlobDataProvider;
use js_sys::Uint8Array;
use serde::Deserialize;
use std::cmp::Ordering;
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

/// The sorting rules for English and Arabic. See data/README.md.
static COLLATION: &[u8] = include_bytes!("../data/collation-en-ar.postcard");

#[derive(Deserialize)]
struct Entry {
    /// The heading that the title belongs under.
    letter: Zeroizing<String>,
    title: Zeroizing<String>,
    /// What a search always looks at, and what it skips while usernames and websites are hidden.
    text: Zeroizing<String>,
    identifiers: Zeroizing<String>,
}

fn collator(arabic: bool) -> Option<Collator> {
    let locale = if arabic { locale!("ar") } else { locale!("en") };
    let mut preferences = CollatorPreferences::from(&locale);
    preferences.numeric_ordering = Some(CollationNumericOrdering::True);
    let mut options = CollatorOptions::default();
    options.strength = Some(Strength::Primary);
    let data = BlobDataProvider::try_new_from_static_blob(COLLATION).ok()?;
    Collator::try_new_with_buffer_provider(&data, preferences, options).ok()
}

/// The place of each entry by title. Titles that count as equal share a place.
fn places(entries: &[Entry], collator: &CollatorBorrowed) -> Vec<u32> {
    let compare = |a: usize, b: usize| {
        collator
            .compare(&entries[a].letter, &entries[b].letter)
            .then_with(|| collator.compare(&entries[a].title, &entries[b].title))
    };
    let mut order: Vec<usize> = (0..entries.len()).collect();
    order.sort_by(|&a, &b| compare(a, b));
    let mut places = vec![0; entries.len()];
    let mut place = 0;
    for pair in order.windows(2) {
        if compare(pair[0], pair[1]) != Ordering::Equal {
            place += 1;
        }
        places[pair[1]] = place;
    }
    places
}

fn matches(entry: &Entry, terms: &[String], hide_identifiers: bool) -> bool {
    terms.iter().all(|term| {
        entry.text.contains(term) || !hide_identifiers && entry.identifiers.contains(term)
    })
}

fn lowercase(text: &mut Zeroizing<String>) {
    *text = Zeroizing::new(text.to_lowercase());
}

#[wasm_bindgen]
#[derive(Default)]
pub struct RecordList {
    entries: Vec<Entry>,
}

#[wasm_bindgen]
impl RecordList {
    #[wasm_bindgen(constructor)]
    pub fn new() -> RecordList {
        Self::default()
    }

    /// Takes the whole list as UTF-8 JSON, clears the caller's bytes and gives the place of each entry by title.
    pub fn replace(&mut self, rows: Uint8Array, arabic: bool) -> Result<Vec<u32>, JsError> {
        let rows = take_secret(rows, MAX_LIST_BYTES)?;
        self.entries.clear();
        let mut entries: Vec<Entry> =
            serde_json::from_slice(&rows).map_err(|_| JsError::new("invalid record list"))?;
        let collator = collator(arabic).ok_or_else(|| JsError::new("sorting is unavailable"))?;
        let places = places(&entries, &collator.as_borrowed());
        for entry in &mut entries {
            lowercase(&mut entry.text);
            lowercase(&mut entry.identifiers);
        }
        self.entries = entries;
        Ok(places)
    }

    /// The positions of the entries that hold every term.
    pub fn search(&self, terms: Vec<String>, hide_identifiers: bool) -> Vec<u32> {
        let terms: Vec<String> = terms.iter().map(|term| term.to_lowercase()).collect();
        (0u32..)
            .zip(&self.entries)
            .filter(|(_, entry)| matches(entry, &terms, hide_identifiers))
            .map(|(at, _)| at)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(title: &str) -> Entry {
        let letter = title.chars().next().filter(|first| first.is_alphabetic());
        Entry {
            letter: Zeroizing::new(
                letter.map_or("#".into(), |first| first.to_uppercase().collect()),
            ),
            title: Zeroizing::new(title.into()),
            text: Zeroizing::new(title.to_lowercase()),
            identifiers: Zeroizing::new("person@example.test".into()),
        }
    }

    fn sorted(titles: &[&str], arabic: bool) -> Vec<String> {
        let entries: Vec<Entry> = titles.iter().map(|title| entry(title)).collect();
        let places = places(&entries, &collator(arabic).unwrap().as_borrowed());
        let mut order: Vec<usize> = (0..titles.len()).collect();
        order.sort_by_key(|&at| places[at]);
        order.into_iter().map(|at| titles[at].into()).collect()
    }

    #[test]
    fn numbers_and_accents_sort_like_a_reader_expects() {
        let titles = ["Bank 10", "zebra", "Élan", "bank 2", "echo", "1 first"];
        let expected = ["1 first", "bank 2", "Bank 10", "echo", "Élan", "zebra"];
        assert_eq!(sorted(&titles, false), expected);
    }

    #[test]
    fn arabic_puts_its_own_letters_first() {
        assert_eq!(
            sorted(&["Amazon", "بنك", "أمازون"], true),
            ["أمازون", "بنك", "Amazon"]
        );
        assert_eq!(
            sorted(&["بنك", "Amazon", "أمازون"], false),
            ["Amazon", "أمازون", "بنك"]
        );
    }

    #[test]
    fn equal_titles_share_a_place() {
        let entries = [entry("mail"), entry("Alpha"), entry("Mail")];
        assert_eq!(
            places(&entries, &collator(false).unwrap().as_borrowed()),
            [1, 0, 1]
        );
    }

    #[test]
    fn search_needs_every_term_and_can_skip_identifiers() {
        let list = RecordList {
            entries: vec![entry("Work mail"), entry("Work phone")],
        };
        assert_eq!(list.search(vec!["WORK".into(), "mail".into()], false), [0]);
        assert_eq!(list.search(vec!["person@".into()], false), [0, 1]);
        assert!(list.search(vec!["person@".into()], true).is_empty());
    }
}
