//! Finds or downloads Gitea's and GitLab's own runners, one version of each, the first time a job
//! needs it. A machine that only runs GitHub's jobs never downloads them.

use crate::error::Error;
use crate::events;
use crate::forge_runner::{Forge, private_dir};
use crate::install;
use std::ffi::OsStr;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

const GITEA_VERSION: &str = "6.2.1";
const GITEA_RELEASES: &str = "https://gitea.com/gitea/runner/releases/download";
const GITLAB_VERSION: &str = "19.7.0";
const GITLAB_RELEASES: &str = "https://gitlab-runner-downloads.s3.amazonaws.com";
/// From release.sha256 of GITLAB_VERSION. Change them with it.
const GITLAB_AMD64: &str = "b6136a264e6576c6ac9df727d1922d39988e85e6163f39009d8bc529d64e8aa1";
const GITLAB_ARM64: &str = "496934e52fe0e86cd8b53e4bbcf69635f711f7a9f7f4e55b4257e5612ff13153";
/// The first gitlab-runner whose `run-single` reads its token from a config file.
const GITLAB_OLDEST: (u32, u32) = (17, 1);

/// Where a runner comes from. Without a `sha256` here, it's read from the release's own list.
struct Release {
    file: String,
    url: String,
    sha256: Option<&'static str>,
}

fn release(forge: Forge, arch: &str) -> Option<Release> {
    let arm = arch == "arm64";
    let arch = if arm { "arm64" } else { "amd64" };
    match forge {
        Forge::Gitea => {
            let file = format!("gitea-runner-{GITEA_VERSION}-linux-{arch}");
            Some(Release {
                url: format!("{GITEA_RELEASES}/v{GITEA_VERSION}/{file}"),
                file,
                sha256: None,
            })
        }
        Forge::Gitlab => Some(Release {
            file: format!("gitlab-runner-{GITLAB_VERSION}-linux-{arch}"),
            url: format!("{GITLAB_RELEASES}/v{GITLAB_VERSION}/binaries/gitlab-runner-linux-{arch}"),
            sha256: Some(if arm { GITLAB_ARM64 } else { GITLAB_AMD64 }),
        }),
        Forge::Forgejo => None,
    }
}

/// The runner on PATH when there's one this CLI can use, else the downloaded one.
pub fn ensure(forge: Forge, root: &Path) -> Result<PathBuf, Error> {
    let (_, arch) = install::platform()?;
    let path = std::env::var_os("PATH").unwrap_or_default();
    if let Some(found) = installed(forge, &path) {
        return Ok(found);
    }
    let release = release(forge, arch)
        .ok_or_else(|| Error::new("RUNNER_DOWNLOAD", "This forge's runner has no download."))?;
    let file = root.join(&release.file);
    if file.exists() {
        return Ok(file);
    }
    events::log(&format!("Downloading {}…", release.file));
    let sha256 = match release.sha256 {
        Some(sha256) => sha256.to_string(),
        None => {
            let (folder, _) = release.url.rsplit_once('/').unwrap_or_default();
            let sums = install::fetch_text(&format!("{folder}/checksums.txt"))?;
            checksum(&sums, &release.file).ok_or_else(|| {
                Error::new(
                    "RUNNER_CHECKSUM",
                    format!("The release has no SHA-256 checksum for {}.", release.file),
                )
            })?
        }
    };
    download(root, &file, &release.url, &sha256)?;
    Ok(file)
}

/// Puts the file in place only once its checksum matches.
fn download(root: &Path, file: &Path, url: &str, sha256: &str) -> Result<(), Error> {
    let io = |e: std::io::Error| Error::new("RUNNER_DOWNLOAD", e.to_string());
    private_dir(root).map_err(io)?;
    let temp = root.join(format!(
        ".download-{}-{}",
        std::process::id(),
        fastrand::u32(..)
    ));
    let result = install::fetch_checked(url, &temp, sha256).and_then(|()| {
        std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o700)).map_err(io)?;
        std::fs::rename(&temp, file).map_err(io)
    });
    let _ = std::fs::remove_file(&temp);
    result
}

/// `name`'s SHA-256 in a `<sha256>  <name>` list.
fn checksum(sums: &str, name: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let (sha256, file) = line.split_once(char::is_whitespace)?;
        let file = file.trim_start().trim_start_matches('*');
        (file == name && install::is_sha256(sha256)).then(|| sha256.to_lowercase())
    })
}

/// The user's own gitea-runner (every version with that name can run one job) or gitlab-runner.
fn installed(forge: Forge, path: &OsStr) -> Option<PathBuf> {
    match forge {
        Forge::Gitea => on_path("gitea-runner", path),
        Forge::Gitlab => on_path("gitlab-runner", path).filter(|program| {
            std::process::Command::new(program)
                .arg("--version")
                .stdin(std::process::Stdio::null())
                .output()
                .ok()
                .and_then(|out| version(&String::from_utf8_lossy(&out.stdout)))
                .is_some_and(|found| found >= GITLAB_OLDEST)
        }),
        Forge::Forgejo => None,
    }
}

/// Major and minor from `Version:      19.7.0`.
fn version(output: &str) -> Option<(u32, u32)> {
    let line = output.lines().find_map(|l| l.strip_prefix("Version:"))?;
    let mut parts = line.trim().split('.');
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

/// The program's full path, skipping PATH's relative folders.
pub fn on_path(name: &str, path: &OsStr) -> Option<PathBuf> {
    std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|file| {
            std::fs::metadata(file)
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::forge_runner::tests::temp;
    use std::io::{Read, Write};

    #[test]
    fn finds_a_files_checksum() {
        let sha = "A".repeat(64);
        let sums = format!(
            "{}  gitea-runner-6.2.1-linux-amd64.xz\n{sha}  gitea-runner-6.2.1-linux-amd64\n",
            "b".repeat(64)
        );
        assert_eq!(
            checksum(&sums, "gitea-runner-6.2.1-linux-amd64"),
            Some("a".repeat(64))
        );
        assert_eq!(checksum(&sums, "gitea-runner-6.2.1-linux-arm64"), None);
        assert_eq!(checksum("short  x", "x"), None);
    }

    #[test]
    fn names_each_platforms_download() {
        assert_eq!(
            release(Forge::Gitea, "x64").unwrap().url,
            "https://gitea.com/gitea/runner/releases/download/v6.2.1/gitea-runner-6.2.1-linux-amd64"
        );
        let gitlab = release(Forge::Gitlab, "arm64").unwrap();
        assert!(
            gitlab
                .url
                .ends_with("/v19.7.0/binaries/gitlab-runner-linux-arm64")
        );
        assert_eq!(gitlab.sha256, Some(GITLAB_ARM64));
        assert!(release(Forge::Forgejo, "x64").is_none());
    }

    #[test]
    fn uses_the_users_gitlab_runner_only_when_its_new_enough() {
        let dir = temp();
        let file = dir.join("gitlab-runner");
        for (version, usable) in [("16.11.0", false), ("17.1.0", true), ("19.7.0", true)] {
            std::fs::write(
                &file,
                format!("#!/bin/sh\necho 'Version:      {version}'\n"),
            )
            .unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            let found = installed(Forge::Gitlab, dir.as_os_str());
            assert_eq!(found.is_some(), usable, "{version}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn keeps_a_download_only_when_its_checksum_matches() {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/runner", server.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in server.incoming().take(2) {
                let mut stream = stream.unwrap();
                let _ = stream.read(&mut [0; 2048]);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\ncontent-length: 5\r\nconnection: close\r\n\r\nhello",
                );
            }
        });
        let root = temp();
        let file = root.join("runner");
        let wrong = download(&root, &file, &url, &"0".repeat(64)).unwrap_err();
        assert_eq!(wrong.code, "RUNNER_CHECKSUM");
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
        let hello = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
        download(&root, &file, &url, hello).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"hello");
        std::fs::remove_dir_all(&root).unwrap();
    }
}
