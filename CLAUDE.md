# CLAUDE.md

1. **STRICT, no exceptions: never name any other PDF library, tool or product anywhere except the comparison section of `README.md`.**
   - This covers competitors, comparison targets, reference tools and test oracles. It applies to every file name, folder name, variable, function, module, import, comment, docstring, doc, script, test, commit message, branch name and pull-request text.
   - Anything that has to name one (comparison scripts, raw results, working notes, build scripts for them) lives in the gitignored `private/` folder and is never committed or pushed.
   - The list of forbidden names is `private/forbidden-names.txt`. Before every commit, run `git ls-files -z | xargs -0 grep -IinFf private/forbidden-names.txt` and fix every hit outside `README.md` before committing.
   - Write that rule itself, and everything else, without naming them. Refer to them as "other libraries", "the reference tool" or "the baseline".
   - If a task seems to need a name outside `README.md`, stop and put the work under `private/` instead.

2. Never commit or push anything under `corpus/` or `private/`. The test PDFs are third-party work.

3. Code stays dependency-free (see `DESIGN.md`). Do not add a crate to the core.
