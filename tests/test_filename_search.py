import asyncio
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from termdeck.config import TermdeckConfig
from termdeck.file_service import ProjectFileService
from termdeck.search_service import FilenameMatcher, ProjectSearchService


class FilenameMatcherTest(unittest.TestCase):
    def rank(self, query: str, name: str, is_directory: bool = False) -> int | None:
        matcher = FilenameMatcher(query)
        rank, placing = matcher.literal_score(name, is_directory)
        if placing is not None:
            return rank
        return FilenameMatcher.FUZZY_RANK if matcher.fuzzy_distance(name) is not None else None

    def test_name_holding_the_query_is_a_literal_match_wherever_it_sits(self) -> None:
        self.assertEqual(self.rank("investigation.md", "investigation.md"), 0)
        self.assertEqual(self.rank("investigation", "investigation.md"), 1)
        self.assertEqual(self.rank("investig", "investigation.md"), 2)
        self.assertEqual(self.rank("investig", "c2o_investigation.md"), FilenameMatcher.CONTAINS_RANK)

    def test_name_needing_edits_is_a_fuzzy_match(self) -> None:
        self.assertEqual(self.rank("invegtisate", "investigate.py"), FilenameMatcher.FUZZY_RANK)
        self.assertEqual(self.rank("sec_fnud", "sec_fund.py"), FilenameMatcher.FUZZY_RANK)
        self.assertEqual(self.rank("investig", "involve_in_lestig.md"), FilenameMatcher.FUZZY_RANK)

    def test_letters_collected_from_across_the_name_do_not_match(self) -> None:
        self.assertIsNone(self.rank("investigate", "in_veg_tis_igate.md"))
        self.assertIsNone(self.rank("investigate", "index_of_generated_states.py"))

    def test_one_typo_is_forgiven_whatever_kind_it_is(self) -> None:
        for name in ["session_manager.py", "sesion_manager.py", "sesssion_manager.py", "sessino_manager.py"]:
            self.assertIsNotNone(self.rank("session_manager", name), name)

    def test_short_queries_get_no_typo_budget(self) -> None:
        self.assertEqual(FilenameMatcher("inv").pieces, [])
        self.assertIsNone(self.rank("inv", "navigate_verbose.py"))
        self.assertEqual(self.rank("inv", "invisible.py"), 2)

    def test_directories_have_no_extension_to_strip(self) -> None:
        self.assertEqual(self.rank("docs.md", "docs.md", is_directory=True), 0)
        self.assertEqual(self.rank("docs", "docs.md", is_directory=False), 1)
        self.assertEqual(self.rank("docs", "docs.md", is_directory=True), 2)

    def test_distance_counts_a_swap_of_neighbours_as_one_typo(self) -> None:
        matcher = FilenameMatcher("markdwon")
        self.assertEqual(matcher.fuzzy_distance("app_markdown_files.js"), 1)


class FuzzyFallbackTest(unittest.TestCase):
    def setUp(self) -> None:
        self.service = ProjectSearchService(ProjectFileService())
        self.candidates = {(f"docs/investigation-{index}.md", False) for index in range(8)}
        self.candidates.add(("src/investigate.py", False))

    def ranks(self, query: str) -> list[int]:
        return [rank for rank, _, _, _, _, _ in self.service._ranked_candidates(self.candidates, query, False)]

    def test_typos_are_not_chased_when_the_query_matched_plenty_as_typed(self) -> None:
        ranks = self.ranks("investigation")

        self.assertEqual(len(ranks), 8)
        self.assertNotIn(FilenameMatcher.FUZZY_RANK, ranks)

    def test_typos_are_chased_when_the_query_matched_almost_nothing(self) -> None:
        ranks = self.ranks("invegtisate")

        self.assertTrue(ranks)
        self.assertEqual(set(ranks), {FilenameMatcher.FUZZY_RANK})

    def test_literal_matches_are_ordered_ahead_of_typo_matches(self) -> None:
        self.candidates.add(("src/investigate_extra.py", False))

        ranks = self.ranks("investigate")

        self.assertEqual(ranks[0], 1)
        self.assertEqual(sorted(ranks), ranks)


class SameNameInManyFoldersTest(unittest.TestCase):
    def test_every_path_of_a_mistyped_name_is_found_though_the_name_is_measured_once(self) -> None:
        service = ProjectSearchService(ProjectFileService())
        candidates = {(f"part-{index}/investigate.py", False) for index in range(20)}
        measured: list[str] = []
        original = FilenameMatcher.fuzzy_distance

        def counting(matcher: FilenameMatcher, basename: str) -> int | None:
            measured.append(basename)
            return original(matcher, basename)

        with patch.object(FilenameMatcher, "fuzzy_distance", counting):
            ranked = service._ranked_candidates(candidates, "invegtisate", False)

        self.assertEqual(len(ranked), 20)
        self.assertEqual(measured.count("investigate.py"), 1)


class FileListReuseTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory, True)
        self.root = Path(directory)
        (self.root / "src").mkdir()
        (self.root / "src" / "session_manager.py").write_text("")
        (self.root / "README.md").write_text("")
        self.service = ProjectSearchService(ProjectFileService())
        self.listings = 0
        original = asyncio.create_subprocess_exec

        async def counting(*argv, **kwargs):
            if argv and argv[1:2] == ("--files",):
                self.listings += 1
            return await original(*argv, **kwargs)

        patcher = patch("termdeck.search_service.asyncio.create_subprocess_exec", counting)
        patcher.start()
        self.addCleanup(patcher.stop)

    async def paths(self, query: str) -> list[str]:
        return [str(hit["path"]) for hit in await self.service.find_files(str(self.root), query, "")]

    async def test_the_next_letters_typed_rank_the_list_the_first_one_fetched(self) -> None:
        # Listing a large repository costs about a second, and every keystroke is a search.
        self.assertIn("src/session_manager.py", await self.paths("sess"))
        self.assertIn("src/session_manager.py", await self.paths("session_m"))
        self.assertEqual(await self.paths("readme"), ["README.md"])

        self.assertEqual(self.listings, 1)

    async def test_a_stale_list_is_fetched_again_and_shows_new_files(self) -> None:
        await self.paths("sess")
        (self.root / "src" / "session_store.py").write_text("")

        with patch.object(TermdeckConfig, "FIND_CANDIDATES_TTL_SECONDS", 0.0):
            found = await self.paths("session_store")

        self.assertEqual(found, ["src/session_store.py"])
        self.assertEqual(self.listings, 2)

    async def test_another_filter_is_another_list(self) -> None:
        await self.service.find_files(str(self.root), "sess", "")
        await self.service.find_files(str(self.root), "sess", "src")

        self.assertEqual(self.listings, 2)


if __name__ == "__main__":
    unittest.main()
