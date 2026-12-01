# List available commands.
default:
    @just --list

# Install dev dependencies.
install:
    pnpm install

# Run the test suite.
test:
    pnpm test

# Type-check the sources.
typecheck:
    pnpm typecheck

# Run all validation.
check: typecheck test
