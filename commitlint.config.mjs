// Conventional commits, enforced in CI on every pull request (STANDARDS 4.14).
// subject-case is off: it rejects subjects that open with a proper noun ("OpenTelemetry ...").
export default {
  extends: ["@commitlint/config-conventional"],
  rules: { "subject-case": [0] },
};
