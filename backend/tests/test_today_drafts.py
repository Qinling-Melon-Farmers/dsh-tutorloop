import concurrent.futures
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from bridge import dispatch
from tutor import controller as c, storage

class TodayDraftTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'workspace.sqlite3'
        self.patch = patch.object(storage, 'DB_PATH', self.path)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.seed = next(s for s in c.seeds() if s['question']['question_type'] == 'short_answer')

    def start(self):
        return c.start_practice(self.seed['question']['id'])

    def test_privacy_clear_submission(self):
        ex = self.start(); eid = ex['id']; version = ex['version']
        self.assertEqual(c.draft_get(eid), {'answer': '', 'revision': 0})
        c.draft_save(eid, 'PRIVATE DRAFT', 0, version)
        self.assertTrue(c.gui_overview()['today']['unfinished'][0]['has_draft'])
        for response in (c.overview(), c.student_state(eid), c.get_context(eid)):
            self.assertNotIn('PRIVATE DRAFT', str(response))
            self.assertNotIn('has_draft', str(response))
        c.draft_clear(eid, 1, version)
        with self.assertRaises(ValueError): c.draft_save(eid, 'old', 1, version)
        c.draft_save(eid, 'new', 2, version)
        attempt = c.submit_answer(eid, 'submitted', 'submission', version)
        self.assertEqual(c.draft_get(eid), {'answer': '', 'revision': 4})
        with self.assertRaises(ValueError): c.draft_save(eid, 'old', 3, version)
        today = c.gui_overview()['today']
        self.assertEqual(today['pending'][0]['attempt_id'], attempt['attempt_id'])
        self.assertEqual(today['unfinished'], [])
        self.assertNotIn('submitted', str(today))

    def test_concurrent_windows(self):
        ex = self.start()
        def write(answer):
            try: return c.draft_save(ex['id'], answer, 0, ex['version'])
            except ValueError: return None
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(write, ['a', 'b']))
        self.assertEqual(sum(x is not None for x in outcomes), 1)
        self.assertEqual(c.draft_get(ex['id'])['revision'], 1)

    def test_upgrade_and_isolation(self):
        ex = self.start()
        con = sqlite3.connect(self.path)
        con.execute('DROP TABLE exercise_drafts')
        con.commit()
        con.close()
        self.assertEqual(c.draft_get(ex['id']), {'answer': '', 'revision': 0})
        c.draft_save(ex['id'], 'private', 0, ex['version'])
        with patch.object(storage, 'DB_PATH', self.path.with_name('other.sqlite3')):
            with self.assertRaises(ValueError): c.draft_get(ex['id'])
        self.assertEqual(c.draft_get(ex['id'])['answer'], 'private')

    def test_today_deduplicates_and_orders_without_private_content(self):
        first = self.start()
        second = self.start()
        c.draft_save(first['id'], 'secret draft', 0, first['version'])
        today = c.gui_overview()['today']
        self.assertEqual([x['exercise_id'] for x in today['unfinished']], [first['id'], second['id']])
        self.assertNotIn('secret draft', str(today))
        c.submit_answer(first['id'], 'one', 'id-one', first['version'])
        c.submit_answer(first['id'], 'one', 'id-one', first['version'])
        today = c.gui_overview()['today']
        self.assertEqual(len(today['pending']), 1)
        self.assertEqual(len(today['unfinished']), 1)

    def test_completed_counts_exercises_only_once(self):
        ex = self.start()
        attempt = c.submit_answer(ex['id'], 'answer', 'completed-one', ex['version'])
        with storage.connect() as con:
            con.execute("UPDATE tutor_attempts SET status='graded' WHERE id=?", (attempt['attempt_id'],))
        self.assertEqual(c.gui_overview()['today']['completed'], 1)
        c.submit_answer(ex['id'], 'second answer', 'completed-two', ex['version'] + 1)
        with storage.connect() as con:
            con.execute("UPDATE tutor_attempts SET status='graded' WHERE submission_id='completed-two'")
        self.assertEqual(c.gui_overview()['today']['completed'], 1)

    def test_failed_submission_preserves_draft(self):
        ex = self.start()
        c.draft_save(ex['id'], 'keep', 0, ex['version'])
        with self.assertRaises(ValueError):
            c.submit_answer(ex['id'], '', 'bad', ex['version'])
        self.assertEqual(c.draft_get(ex['id']), {'answer': 'keep', 'revision': 1})

    def test_shapes_and_validation(self):
        ex = self.start()
        response = dispatch({'action': 'gui_overview', 'payload': {}})
        self.assertEqual(set(response['today']), {'completed', 'pending', 'unfinished', 'recent_at', 'recent_feedback'})
        self.assertEqual(set(response['today']['unfinished'][0]), {'exercise_id', 'skill', 'has_draft'})
        self.assertNotIn('today', dispatch({'action': 'overview'}))
        for bad in (True, -1, '1'):
            with self.assertRaises(ValueError): c.draft_save(ex['id'], 'a', bad, ex['version'])

    def test_submit_checks_draft_revision_without_breaking_idempotency(self):
        ex = self.start(); eid = ex['id']; version = ex['version']
        c.draft_save(eid, 'first window', 0, version)
        c.draft_save(eid, 'newer window', 1, version)
        with self.assertRaisesRegex(ValueError, '草稿'):
            c.submit_answer(eid, 'first window', 'stale', version, draft_revision=1)
        self.assertEqual(c.draft_get(eid), {'answer': 'newer window', 'revision': 2})
        self.assertEqual(c.attempts_for(eid), [])
        result = c.submit_answer(eid, 'newer window', 'accepted', version, draft_revision=2)
        self.assertEqual(c.draft_get(eid), {'answer': '', 'revision': 3})
        self.assertEqual(c.submit_answer(eid, 'newer window', 'accepted', version, draft_revision=2)['attempt_id'], result['attempt_id'])
        for bad in (True, -1, '2'):
            with self.assertRaises(ValueError): c.submit_answer(eid, 'answer', 'bad', version, draft_revision=bad)

    def test_recent_feedback_order_and_redaction_and_redraft(self):
        first, second = self.start(), self.start()
        a = c.submit_answer(first['id'], 'PRIVATE ANSWER ONE', 'feedback-one', first['version'])
        b = c.submit_answer(second['id'], 'PRIVATE ANSWER TWO', 'feedback-two', second['version'])
        with storage.connect() as con:
            con.execute("UPDATE tutor_attempts SET status='graded',feedback='secret feedback' WHERE id IN (?,?)", (a['attempt_id'], b['attempt_id']))
            con.execute('INSERT INTO feedback_times VALUES (?,?)', (a['attempt_id'], '2026-12-23T10:00:00+00:00'))
            con.execute('INSERT INTO feedback_times VALUES (?,?)', (b['attempt_id'], '2026-12-22T10:00:00+00:00'))
        c.draft_save(first['id'], 'PRIVATE REDRAFT', 1, first['version'] + 1)
        today = c.gui_overview()['today']
        self.assertEqual([item['exercise_id'] for item in today['recent_feedback']], [first['id'], second['id']])
        self.assertEqual(set(today['recent_feedback'][0]), {'exercise_id', 'attempt_id', 'skill', 'feedback_at'})
        self.assertTrue(any(item['exercise_id'] == first['id'] and item['has_draft'] for item in today['unfinished']))
        for secret in ('PRIVATE ANSWER', 'PRIVATE REDRAFT', 'secret feedback'):
            self.assertNotIn(secret, str(today))

    def test_automatic_grading_records_feedback_time(self):
        seed = next(s for s in c.seeds() if s['question']['question_type'] == 'single_choice')
        ex = c.start_practice(seed['question']['id'])
        answer = seed['question']['correct_option_id']
        result = c.submit_answer(ex['id'], answer, 'auto-feedback', ex['version'], draft_revision=0)
        self.assertEqual(result['status'], 'graded')
        feedback = c.gui_overview()['today']['recent_feedback'][0]
        self.assertEqual(feedback['attempt_id'], result['attempt_id'])
        with storage.connect() as con:
            stamp = con.execute('SELECT graded_at FROM feedback_times WHERE attempt_id=?', (result['attempt_id'],)).fetchone()
        self.assertEqual(feedback['feedback_at'], stamp['graded_at'])
