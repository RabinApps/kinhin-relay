import { api } from "@/lib/api";

/**
 * Whether this relay still needs its GitHub App: a one-click deploy creates it on first run
 * (apps/api/src/routes/setup.ts). Anything but a clear yes shows the normal sign-in.
 */
export async function needsGitHubApp() {
  try {
    const status = await api<{ needsGitHubApp?: boolean }>("/setup");

    return status.needsGitHubApp === true;
  } catch {
    return false;
  }
}

/**
 * Sends the browser to GitHub's "new App" form with this relay's App manifest, under the person's
 * own account or the organization they name. GitHub comes back to the API, which saves the App.
 */
export async function createGitHubApp(organization: string) {
  const { action, manifest } = await api<{ action: string; manifest: string }>(
    "/setup/github-app",
    { method: "POST", body: JSON.stringify({ organization }) },
  );

  const form = document.createElement("form");
  form.method = "post";
  form.action = action;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = manifest;
  form.append(field);
  document.body.append(form);
  form.submit();
}
