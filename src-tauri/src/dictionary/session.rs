use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use super::{
    mdict::{MdictBinaryResource, MdictError, MdictReader},
    stardict::{StarDictError, StarDictReader},
};

enum DictionarySessionResource {
    #[cfg(test)]
    Marker,
    Mdict(Arc<MdictReader>),
    StarDict(Arc<StarDictReader>),
}

#[derive(Default)]
pub struct DictionarySessionManager {
    resources: Mutex<HashMap<u64, HashMap<String, DictionarySessionResource>>>,
}

impl DictionarySessionManager {
    #[cfg(test)]
    pub fn attach(&self, session_id: u64, dictionary_id: String) -> Result<(), String> {
        let mut resources = self
            .resources
            .lock()
            .map_err(|_| "dictionary session lock failed".to_string())?;
        resources
            .entry(session_id)
            .or_default()
            .insert(dictionary_id, DictionarySessionResource::Marker);
        Ok(())
    }

    pub fn get_or_open_stardict(
        &self,
        session_id: u64,
        dictionary_id: &str,
        open: impl FnOnce() -> Result<StarDictReader, StarDictError>,
    ) -> Result<Arc<StarDictReader>, StarDictError> {
        let mut resources = self
            .resources
            .lock()
            .map_err(|_| StarDictError::new("sessionLockFailed", "Dictionary session lock failed."))?;
        if let Some(DictionarySessionResource::StarDict(reader)) = resources
            .get(&session_id)
            .and_then(|session| session.get(dictionary_id))
        {
            return Ok(Arc::clone(reader));
        }
        let reader = Arc::new(open()?);
        resources.entry(session_id).or_default().insert(
            dictionary_id.to_string(),
            DictionarySessionResource::StarDict(Arc::clone(&reader)),
        );
        Ok(reader)
    }

    pub fn get_or_open_mdict(
        &self,
        session_id: u64,
        dictionary_id: &str,
        open: impl FnOnce() -> Result<MdictReader, MdictError>,
    ) -> Result<Arc<MdictReader>, MdictError> {
        let mut resources = self
            .resources
            .lock()
            .map_err(|_| MdictError::new("sessionLockFailed", "Dictionary session lock failed."))?;
        if let Some(DictionarySessionResource::Mdict(reader)) = resources
            .get(&session_id)
            .and_then(|session| session.get(dictionary_id))
        {
            return Ok(Arc::clone(reader));
        }
        let reader = Arc::new(open()?);
        resources.entry(session_id).or_default().insert(
            dictionary_id.to_string(),
            DictionarySessionResource::Mdict(Arc::clone(&reader)),
        );
        Ok(reader)
    }

    pub fn load_mdict_resource(
        &self,
        session_id: u64,
        dictionary_id: &str,
        key: &str,
    ) -> Result<Option<MdictBinaryResource>, MdictError> {
        self.mdict_reader(session_id, dictionary_id)?.load_binary_resource(key)
    }

    pub fn mdict_reader(&self, session_id: u64, dictionary_id: &str) -> Result<Arc<MdictReader>, MdictError> {
        let resources = self
            .resources
            .lock()
            .map_err(|_| MdictError::new("sessionLockFailed", "Dictionary session lock failed."))?;
        let Some(DictionarySessionResource::Mdict(reader)) = resources
            .get(&session_id)
            .and_then(|session| session.get(dictionary_id))
        else {
            return Err(MdictError::new(
                "mdictSessionReleased",
                "The MDict session is no longer available.",
            ));
        };
        Ok(Arc::clone(reader))
    }

    pub fn release(&self, session_id: u64) -> Result<usize, String> {
        let mut resources = self
            .resources
            .lock()
            .map_err(|_| "dictionary session lock failed".to_string())?;
        Ok(resources.remove(&session_id).map_or(0, |items| items.len()))
    }

    pub fn release_all(&self) -> Result<usize, String> {
        let mut resources = self
            .resources
            .lock()
            .map_err(|_| "dictionary session lock failed".to_string())?;
        let count = resources.values().map(HashMap::len).sum();
        resources.clear();
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::{DictionarySessionManager, StarDictError};

    #[test]
    fn releases_only_resources_owned_by_the_requested_session() {
        let sessions = DictionarySessionManager::default();
        sessions.attach(1, "first".to_string()).unwrap();
        sessions.attach(1, "second".to_string()).unwrap();
        sessions.attach(2, "third".to_string()).unwrap();
        assert_eq!(sessions.release(1).unwrap(), 2);
        assert_eq!(sessions.release_all().unwrap(), 1);
        assert_eq!(sessions.release_all().unwrap(), 0);
    }

    #[test]
    fn failed_dictionary_open_does_not_create_an_empty_session() {
        let sessions = DictionarySessionManager::default();

        let result = sessions.get_or_open_stardict(7, "missing", || {
            Err(StarDictError::new("openFailed", "Synthetic open failure."))
        });

        assert!(result.is_err());
        assert!(sessions.resources.lock().unwrap().is_empty());
    }
}
