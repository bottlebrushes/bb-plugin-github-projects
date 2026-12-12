# bb-plugin-github-projects

Create and import GitHub repositories directly from BB's native project picker and CLI.

## Features

- **Native Picker Integration**: Injects dedicated "New project on GitHub" and "Import from GitHub" options directly into BB's project dropdown.
- **One-Line Project Creation**: Quickly create private GitHub repositories with auto-cloning and project registration.
- **Repository Import**: Browse and import every repository the GitHub CLI account can access (owned, collaborator, and organization repositories), hiding ones already registered as BB projects. Importing reuses an existing clone at the target folder.
- **CLI & Agent Commands**: Manage projects via the `bb gh-project` CLI and agent skill.

## Screenshots

### Native Project Picker Dropdown
![Native Picker Dropdown](docs/screenshots/picker-dropdown.png)

### Import from GitHub Modal
![Import from GitHub Modal](docs/screenshots/import-modal.png)

## Commands

```bash
# Create a new repository on GitHub and register it in BB
bb gh-project create <name> [--public] [--description <desc>] [--dir <path>]

# Import a repository you can access (reuses an existing clone of it at the target folder)
bb gh-project import <owner/repo> [--dir <path>]

# List accessible repositories (owned, collaborator, organization) not yet registered in BB
bb gh-project available

# List all registered BB projects with their Git remotes
bb gh-project list
```

## Requirements

- GitHub CLI (`gh`) installed and authenticated on the machine running BB.
