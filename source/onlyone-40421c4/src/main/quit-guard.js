'use strict'

// Выход из приложения — единственный момент, когда несохранённую историю ещё
// можно дописать синхронно: после выхода фоновую запись никто не дождётся.
// Если дописать не удалось, молча выходить нельзя — человек потеряет диалоги и
// не заметит. Поэтому решение «выйти всё равно» всегда остаётся за человеком.

// Only the explicit 'force' response allows quitting without a saved history.
function create({ save, ask, onProblem = () => {}, quit }) {
  let leaveNow = false
  return function onBeforeQuit(event) {
    // Вторая попытка после согласия: больше не спрашиваем и не мешаем выйти.
    if (leaveNow) return true
    try {
      save()
      return true
    } catch (error) {
      onProblem(error)
      event.preventDefault()
      const action = ask(error)
      if (action === 'force') leaveNow = true
      if (action === 'retry' || leaveNow) quit()
      return false
    }
  }
}

module.exports = { create }
