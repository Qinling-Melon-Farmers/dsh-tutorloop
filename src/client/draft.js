import { useEffect, useRef, useState } from 'react'
import { studentAction } from './api.js'

// Each exercise owns its queue. A detached queue can finish saving, but cannot
// update the visible answer after the learner has opened another exercise.
export function useExerciseDraft({ cwd, exercise, enabled, answer, setAnswer, language }) {
  const current = useRef(null)
  const [view, setView] = useState({ status: '', loading: false, hasDraft: false })
  const tr = (zh, en) => language === 'zh' ? zh : en
  const show = (entry, patch) => {
    if (current.current === entry && entry.attached) setView(old => ({ ...old, ...patch }))
  }
  const save = entry => {
    clearTimeout(entry.timer)
    if (!entry.ready || entry.closed || !entry.dirty) return entry.queue
    const text = entry.text
    entry.dirty = false
    show(entry, { status: tr('正在保存草稿…', 'Saving draft…') })
    entry.queue = entry.queue.then(async () => {
      if (entry.closed || entry.failed) { entry.dirty = true; return }
      const result = await studentAction(cwd, 'draft_save', {
        exercise_id: entry.id, answer: text, revision: entry.revision,
        expected_version: entry.version,
      })
      entry.revision = result.revision
      show(entry, { status: tr('草稿已保存', 'Draft saved'), hasDraft: Boolean(text) })
    }).catch(error => {
      entry.dirty = true
      entry.failed = true
      show(entry, { status: tr('草稿保存失败或发生冲突，请复制答案后重新打开练习。', 'Draft save failed or conflicted. Copy your answer and reopen the exercise.') })
    })
    return entry.queue
  }
  const schedule = entry => {
    clearTimeout(entry.timer)
    entry.timer = setTimeout(() => save(entry), 800)
  }
  useEffect(() => {
    if (!enabled || !cwd || !exercise?.id) {
      current.current = null
      setView({ status: '', loading: false, hasDraft: false })
      return
    }
    const entry = { id: exercise.id, version: exercise.version, revision: 0, text: '', dirty: false, ready: false, closed: false, attached: true, queue: Promise.resolve() }
    current.current = entry
    setAnswer('')
    setView({ status: tr('正在恢复草稿…', 'Restoring draft…'), loading: true, hasDraft: false })
    studentAction(cwd, 'draft_get', { exercise_id: entry.id }).then(result => {
      entry.revision = result.revision ?? 0
      entry.text = result.answer || ''
      entry.ready = true
      if (entry.attached && current.current === entry) {
        setAnswer(entry.text)
        setView({ status: entry.text ? tr('已恢复草稿', 'Draft restored') : '', loading: false, hasDraft: Boolean(entry.text) })
      }
    }).catch(() => {
      entry.failed = true
      show(entry, { status: tr('草稿读取失败，请重新打开练习。', 'Could not load draft. Reopen the exercise.'), loading: true })
    })
    return () => {
      entry.attached = false
      save(entry)
      if (current.current === entry) current.current = null
    }
  }, [cwd, exercise?.id, enabled])
  // Version changes (e.g. a rubric update) apply to subsequent saves.
  useEffect(() => {
    if (current.current && exercise?.id === current.current.id) current.current.version = exercise.version
  }, [exercise?.id, exercise?.version])
  useEffect(() => {
    const flush = () => { if (current.current) save(current.current) }
    const onVisibility = () => { if (document.hidden) flush() }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', flush)
    return () => { document.removeEventListener('visibilitychange', onVisibility); window.removeEventListener('pagehide', flush) }
  }, [])
  function change(text) {
    setAnswer(text)
    const entry = current.current
    if (!entry || entry.closed) return
    entry.text = text
    entry.dirty = true
    entry.failed = false
    show(entry, { status: tr('等待自动保存…', 'Waiting to save…') })
    schedule(entry)
  }
  async function beforeSubmit() {
    const entry = current.current
    if (!entry) return true
    await save(entry)
    if (entry.failed || entry.dirty) return false
    entry.closed = true
    return true
  }
  function submitFailed() {
    const entry = current.current
    if (entry) entry.closed = false
  }
  async function submitted(version) {
    const entry = current.current
    if (!entry) return
    entry.closed = true
    clearTimeout(entry.timer)
    if (version != null) entry.version = version
    show(entry, { status: tr('正在恢复草稿…', 'Restoring draft…'), loading: true })
    try {
      const result = await studentAction(cwd, 'draft_get', { exercise_id: entry.id })
      entry.revision = result.revision
      entry.text = result.answer || ''
      entry.dirty = false
      entry.failed = false
      entry.closed = false
      if (entry.attached && current.current === entry) setAnswer(entry.text)
      show(entry, { status: entry.text ? tr('已恢复草稿', 'Draft restored') : '', loading: false, hasDraft: Boolean(entry.text) })
    } catch {
      show(entry, { status: tr('草稿读取失败，请重新打开练习。', 'Could not load draft. Reopen the exercise.'), loading: true })
    }
  }
  async function discard() {
    const entry = current.current
    if (!entry || !window.confirm(tr('确定放弃这份草稿吗？', 'Discard this draft?'))) return
    await save(entry)
    if (entry.failed) return
    entry.closed = true
    show(entry, { status: tr('正在放弃草稿…', 'Discarding draft…'), loading: true })
    try {
      const result = await studentAction(cwd, 'draft_clear', { exercise_id: entry.id, revision: entry.revision, expected_version: entry.version })
      entry.revision = result.revision
      entry.text = ''
      entry.dirty = false
      if (entry.attached && current.current === entry) setAnswer('')
      show(entry, { status: tr('草稿已放弃', 'Draft discarded'), loading: false, hasDraft: false })
    } catch {
      show(entry, { status: tr('放弃草稿失败或发生冲突，请重新打开练习。', 'Could not discard draft or a conflict occurred. Reopen the exercise.'), loading: false })
    } finally { entry.closed = false }
  }
  return { ...view, change, beforeSubmit, submitFailed, submitted, discard, revision: () => current.current?.revision, flush: () => current.current && save(current.current) }
}
