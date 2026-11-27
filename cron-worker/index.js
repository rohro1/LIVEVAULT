export default {
  async scheduled(event, env, ctx) {
    const response = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/monitor.yml/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GITHUB_PAT}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "User-Agent": "LIVEVAULT-cron-worker",
        },
        body: JSON.stringify({ ref: "main" }),
      }
    );
    if (response.status !== 204) {
      console.error(`Dispatch failed: HTTP ${response.status}`);
    } else {
      console.log("Monitor dispatched successfully");
    }
  },
};
