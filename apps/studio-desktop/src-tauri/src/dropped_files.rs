use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use std::{collections::HashMap, fs::{self, File, Metadata}, io::{Read, Seek, SeekFrom}, path::PathBuf, sync::Mutex};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedFileInfo { pub id: String, pub name: String, pub size: u64 }
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedItems { pub files: Vec<DroppedFileInfo>, pub directories: Vec<String>, pub errors: Vec<String> }
struct DroppedFile { file: File, metadata: Metadata }
#[derive(Default)]
pub struct DroppedFiles { files: Mutex<HashMap<String, DroppedFile>> }
impl DroppedFiles {
    pub fn capture(&self, paths: &[PathBuf]) -> DroppedItems {
        let mut result = DroppedItems { files: vec![], directories: vec![], errors: vec![] };
        let Ok(mut files) = self.files.lock() else { result.errors.push("DROP_STORE_UNAVAILABLE".into()); return result; };
        for path in paths.iter().take(16) {
            let inspected = (|| -> Result<(), String> {
                let metadata = fs::symlink_metadata(path).map_err(|_| "DROP_FILE_UNREADABLE")?;
                if metadata.file_type().is_symlink() { return Err("DROP_SYMLINK_DENIED".into()); }
                if metadata.is_dir() { result.directories.push(path.to_string_lossy().into()); return Ok(()); }
                if !metadata.is_file() || metadata.len() > 128 * 1024 * 1024 || files.len() >= 128 { return Err("DROP_FILE_LIMIT".into()); }
                let file = File::open(path).map_err(|_| "DROP_FILE_UNREADABLE")?;
                let opened = file.metadata().map_err(|_| "DROP_FILE_UNREADABLE")?;
                if !same_file(&metadata, &opened) { return Err("DROP_FILE_CHANGED".into()); }
                let mut random = [0u8; 16]; getrandom::fill(&mut random).map_err(|_| "DROP_ID_UNAVAILABLE")?;
                let id: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
                result.files.push(DroppedFileInfo { id: id.clone(), name: path.file_name().unwrap_or_default().to_string_lossy().into(), size: opened.len() });
                files.insert(id, DroppedFile { file, metadata: opened }); Ok(())
            })();
            if let Err(error) = inspected { result.errors.push(error); }
        }
        result
    }
    pub fn chunk(&self, id: &str, offset: u64, length: usize) -> Result<String, String> {
        if length == 0 || length > 128 * 1024 { return Err("DROP_CHUNK_LIMIT".into()); }
        let mut files = self.files.lock().map_err(|_| "DROP_STORE_UNAVAILABLE")?;
        let source = files.get_mut(id).ok_or("DROP_FILE_NOT_FOUND")?;
        let current = source.file.metadata().map_err(|_| "DROP_FILE_UNREADABLE")?;
        if !same_file(&source.metadata, &current) || offset > current.len() { return Err("DROP_FILE_CHANGED".into()); }
        source.file.seek(SeekFrom::Start(offset)).map_err(|_| "DROP_FILE_UNREADABLE")?;
        let mut bytes = vec![0u8; length.min((current.len() - offset) as usize)];
        source.file.read_exact(&mut bytes).map_err(|_| "DROP_FILE_UNREADABLE")?;
        let after = source.file.metadata().map_err(|_| "DROP_FILE_UNREADABLE")?;
        if !same_file(&source.metadata, &after) { return Err("DROP_FILE_CHANGED".into()); }
        Ok(STANDARD.encode(bytes))
    }
    pub fn release(&self, id: &str) { if let Ok(mut files) = self.files.lock() { files.remove(id); } }
}
fn same_file(a: &Metadata, b: &Metadata) -> bool {
    #[cfg(unix)] { use std::os::unix::fs::MetadataExt; if a.dev() != b.dev() || a.ino() != b.ino() { return false; } }
    a.is_file() && b.is_file() && a.len() == b.len() && a.modified().ok() == b.modified().ok()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dropped_bytes_require_a_real_drop_and_keep_the_selected_identity() {
        let root = std::env::temp_dir().join(format!("am-drop-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir(&root).unwrap(); let source = root.join("notes.txt"); fs::write(&source, b"abcdef").unwrap();
        let store = DroppedFiles::default(); assert!(store.chunk(source.to_str().unwrap(), 0, 3).is_err());
        let captured = store.capture(&[source.clone()]); assert_eq!(captured.files.len(), 1); let id = &captured.files[0].id;
        assert_eq!(STANDARD.decode(store.chunk(id, 1, 3).unwrap()).unwrap(), b"bcd");
        assert!(store.chunk(id, 0, 128 * 1024 + 1).is_err());
        fs::write(&source, b"changed").unwrap(); assert!(store.chunk(id, 0, 3).is_err());
        store.release(id); assert!(store.chunk(id, 0, 3).is_err()); fs::remove_dir_all(root).unwrap();
    }
}
