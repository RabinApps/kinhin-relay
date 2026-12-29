import { api } from "@/lib/api";

/**
 * What the sign-in page shows (apps/api/src/routes/setup.ts). `needsGitHubApp`: this relay still
 * needs its GitHub App, which a one-click deploy creates on first run. `emailSignIn`: people can sign
 * in with an emailed code. Anything but a clear yes shows only the GitHub sign-in.
 */
export async function signInSetup() {
  try {
    const status = await api<{ needsGitHubApp?: boolean; emailSignIn?: boolean }>("/setup");

    return {
      needsGitHubApp: status.needsGitHubApp === true,
      emailSignIn: status.emailSignIn === true,
    };
  } catch {
    return { needsGitHubApp: false, emailSignIn: false };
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
