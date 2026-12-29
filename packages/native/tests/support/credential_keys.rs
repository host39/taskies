use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;

thread_local! {
    static KEYS: RefCell<BTreeMap<String,String>> = const { RefCell::new(BTreeMap::new()) };
    pub(super) static LOCKED: Cell<bool> = const {Cell::new(false)};
    pub(super) static BAD_SAVE: Cell<bool> = const {Cell::new(false)};
}

pub(super) fn load(name: &str) -> Result<Option<String>, ()> {
    if LOCKED.get() {
        return Err(());
    }
    Ok(KEYS.with_borrow(|keys| keys.get(name).cloned()))
}
pub(super) fn save(name: &str, value: &str) -> Result<(), ()> {
    if LOCKED.get() {
        return Err(());
    }
    let value = if BAD_SAVE.get() { "broken" } else { value };
    KEYS.with_borrow_mut(|keys| keys.insert(name.to_owned(), value.to_owned()));
    Ok(())
}
pub(super) fn remove(name: &str) -> Result<(), ()> {
    KEYS.with_borrow_mut(|keys| keys.remove(name));
    Ok(())
}
