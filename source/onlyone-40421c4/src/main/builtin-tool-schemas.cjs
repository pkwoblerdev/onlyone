'use strict'

const { TOOL_DEFINITION: FORK_PROPOSAL_TOOL } = require('./fork-proposal-tool.cjs')

const TOOL_DEFINITIONS = [
  ...require('./desk-tools.cjs').deskToolSchemas,
  require('./ui-widgets.cjs').uiWidgetToolSchema,
  {
    ...require('./harness-audit.cjs').REPORT_HARNESS_ISSUE_SCHEMA,
    function: {
      ...require('./harness-audit.cjs').REPORT_HARNESS_ISSUE_SCHEMA.function,
      name: 'report_harness_issue'
    }
  },
  {
    type: 'function',
    function: {
      name: 'define_tool',
      description: 'Написать себе инструмент на Node.js и дальше вызывать его как обычный инструмент. Нужен, когда задача — это цикл по многим файлам, разбор или подсчёт, который иначе пришлось бы делать вручную шаг за шагом. Код должен экспортировать функцию: module.exports = async (args) => {…}. Запускается отдельным процессом в рабочей папке; доступны встроенные модули Node (fs, path и прочие). Пользователь читает код и подтверждает создание. После создания вызывай инструмент по имени own_<имя>.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Короткое имя: латиница в нижнем регистре, цифры, подчёркивания. Например: count_todos.' },
          description: { type: 'string', description: 'Что инструмент делает — это описание увидишь ты сам при следующем вызове.' },
          parameters: { type: 'object', description: 'JSON Schema аргументов инструмента, как у обычного инструмента.' },
          code: { type: 'string', description: 'Полный код файла. module.exports = async (args) => { … return результат }' }
        },
        required: ['name', 'description', 'code']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'Показать дерево файлов и папок рабочей директории. Вызывай первым, когда не знаешь структуру проекта. Путь относительный, для корня передай точку.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Относительный путь внутри рабочей папки.' },
          depth: { type: 'integer', minimum: 1, maximum: 4, description: 'Глубина сканирования папок (по умолчанию 2).' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Найти текст или регулярное выражение по файлам рабочей папки: где определена функция, где встречается строка. Возвращает файлы, номера строк и сами строки — вместо перечитывания файлов целиком. Обходит node_modules, .git, сборки и бинарники. Нужен только путь к файлу — передай один glob без query (у строк будет line: 0).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Что искать, например assert.equal или function\\s+runAgentLoop.' },
          path: { type: 'string', description: 'Подпапка поиска вместо всей рабочей папки, например src/main.' },
          glob: { type: 'string', description: 'Фильтр по имени файла: *.js, *.cjs, src/**/*.md.' },
          regex: { type: 'boolean', description: 'true — query разбирается как регулярное выражение.' },
          ignore_case: { type: 'boolean', description: 'Игнорировать регистр (по умолчанию true).' },
          max_matches: { type: 'integer', minimum: 1, maximum: 500, description: 'Сколько совпадений вернуть, по умолчанию 200.' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'find_symbol',
      description: 'Найти, где определена функция, класс, константа или IPC-канал, по имени (целиком или частью): файл и строка. Без name — карта проекта: файл и его главные символы. Точнее и дешевле перебора файлов; текст внутри кода ищи через search_files.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Имя или его часть, например verifySession. Пусто — карта проекта.' },
          kind: { type: 'string', enum: ['function', 'class', 'const', 'type', 'ipc'], description: 'Только символы этого вида (необязательно).' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Сколько совпадений вернуть, по умолчанию 30.' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Прочитать текстовый файл проекта. Обязателен перед любой правкой файла; вместо просьбы к пользователю прислать содержимое. По умолчанию читает до 120 строк, большие файлы — частями через start_line и end_line.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Относительный путь к файлу.' },
          start_line: { type: 'integer', minimum: 1, description: 'Начальная строка для чтения (1-based, опционально).' },
          end_line: { type: 'integer', minimum: 1, description: 'Конечная строка для чтения (1-based, опционально).' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Создать файл или полностью перезаписать существующий: содержимое заменяется целиком, а не дописывается, поэтому сначала прочитай файл через read_file. Передавай полный текст. Часть файла правь через edit_file. Пользователь подтверждает операцию.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Относительный путь к файлу.' },
          content: { type: 'string', description: 'Новое содержимое файла целиком.' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Заменить фрагмент в существующем файле: old_str — точный кусок текущего текста, new_str — замена. Уходит и подтверждается только изменение, а не весь файл. old_str должен встречаться ровно один раз — добавь соседние строки для уникальности или передай replace_all: true. Окончания строк и отступы сохраняются. Перед правкой прочитай участок через read_file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Относительный путь к существующему файлу.' },
          old_str: { type: 'string', description: 'Фрагмент файла, который нужно заменить, слово в слово.' },
          new_str: { type: 'string', description: 'Новый текст на его месте. Пустая строка удаляет фрагмент.' },
          replace_all: { type: 'boolean', description: 'true — заменить все вхождения old_str (по умолчанию нужно ровно одно).' }
        },
        required: ['path', 'old_str', 'new_str']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description:
        'Прочитать веб-страницу по ссылке: документацию, статью, README, ответ API. Возвращает текст без разметки, заголовки как #, ссылки абсолютные. Длинная страница отдаётся частями: при nextOffset продолжай тем же вызовом с offset. Только http и https. Первое обращение к каждому сайту подтверждает пользователь, адреса локальной сети — всегда. Содержимое файлов, ключи и личные данные в адрес не подставляй.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Полная ссылка, например https://nodejs.org/api/fs.html' },
          offset: { type: 'integer', minimum: 0, description: 'С какого знака читать: nextOffset из прошлого ответа.' },
          max_chars: { type: 'integer', minimum: 1000, maximum: 60000, description: 'Сколько знаков вернуть, по умолчанию 20000.' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browse_page',
      description: 'Открыть страницу в изолированном фоновом браузере и прочитать её содержимое (заголовок, читаемый текст, ссылки). Браузер работает скрытно без разрешений и изолирован от локальной сети. Только http:// и https://. По умолчанию страница открывается без входов в аккаунты. Если нужна страница, где человек уже вошёл (почта, кабинеты, соцсети, админки), ставь in_user_browser: true — страница откроется в браузере человека из панели «Браузер», с его входами; человек подтвердит это один раз за ход. Если сайт просит войти — скажи человеку войти во вкладке «Браузер» панели и повтори.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Полная ссылка на веб-страницу (http:// или https://)' },
          in_user_browser: { type: 'boolean', description: 'Открыть в браузере человека — с его входами в аккаунты. Нужно подтверждение человека (один раз за ход). Там действия настоящие: перед оплатой, отправкой, публикацией или удалением чего-либо сначала спроси человека (ask_user), даже если он уже разрешил вход.' },
          show_to_user: { type: 'boolean', description: 'Открыть страницу В ПАНЕЛИ «Браузер» человека, в его текущей вкладке (новых вкладок не плодит): так делай, когда человек просит «открой сайт/страницу». Дальше browse_click, browse_input и browse_screenshot работают на этой же видимой странице. Нужно подтверждение человека (один раз за ход).' },
          max_chars: { type: 'integer', minimum: 1000, maximum: 100000, description: 'Лимит символов текста, по умолчанию 50000.' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browse_click',
      description: 'Кликнуть по элементу страницы, которую ты уже открыл в browse_page. Адрес здесь не принимается: действие идёт по тому же живому документу, чей список элементов ты видел. Мишень — номер строки из `elements` (поле `index`) или видимый текст (`text`). Ответ возвращает, куда кликнул и что на странице теперь; адрес мог измениться после клика — сверяйся с ним.',
      parameters: {
        type: 'object',
        properties: {
          index: { type: 'integer', minimum: 0, description: 'Номер элемента в списке `elements` из ответа browse_page или browse_click.' },
          text: { type: 'string', description: 'Видимый текст, подпись или имя элемента — если номер тебе неизвестен.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browse_input',
      description: 'Ввести текст в поле открытой страницы (та же живая страница, что в browse_click). Поля-секреты отклоняются: пароль, токен, ключ API ввести нельзя, и переданный текст никуда не записывается. `enter` отправляет форму сразу после ввода.',
      parameters: {
        type: 'object',
        properties: {
          index: { type: 'integer', minimum: 0, description: 'Номер поля в списке `elements`.' },
          text: { type: 'string', description: 'Видимая подпись или имя поля — если номер неизвестен.' },
          value: { type: 'string', description: 'Что ввести в поле.' },
          enter: { type: 'boolean', description: 'Нажать Enter после ввода, то есть отправить форму.' }
        },
        required: ['value']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browse_screenshot',
      description: 'Снять кадр открытой страницы. Кадр сразу приходит тебе картинкой следующим сообщением (если модель принимает изображения), а человек видит его уменьшенную копию прямо в строке этого шага и целиком — в живом виде панели. Нужен новый взгляд на страницу после клика или ввода.',
      parameters: {
        type: 'object',
        properties: {
          full: { type: 'boolean', description: 'Снять всю страницу, а не видимую часть.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'watch_page',
      description: 'Показать человеку локальное уведомление с отметкой источника при изменении уже открытой вкладки. Это не расписание: модель не пробуждается, содержимое и снимок страницы никуда не отправляются, других действий нет.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Адрес уже открытой и загруженной вкладки. Без адреса — текущая вкладка браузера.' },
          wake_on: { type: 'string', enum: ['any_change', 'text_appears'], description: 'Уведомить при изменении видимого текста или появлении указанного фрагмента.' },
          text: { type: 'string', description: 'Буквальный фрагмент для text_appears.' },
          min_seconds: { type: 'integer', minimum: 3, maximum: 3600, description: 'Ограничение частоты уведомлений, а не расписание.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'stop_watching',
      description: 'Остановить слежение за страницей, начатое watch_page. Без id — все слежения этого чата.',
      parameters: { type: 'object', properties: { watch_id: { type: 'string', description: 'id из ответа watch_page.' } } }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Выполнить команду оболочки в рабочей папке и получить вывод: собрать проект, запустить тесты, например «npm test» вместо «тесты должны пройти». Отдельный процесс с таймаутом; длинный вывод — начало и конец. Для долгих команд можно задать async_after_ms (перевести в фон и вернуть async_handle), затем читать вывод через async_handle или остановить через stop_handle. На Windows оболочка — cmd.exe: PowerShell вызывай явно (powershell -NoProfile -Command "…"); текущее время и дата уже есть в системном сообщении, командой их спрашивать не нужно. В ручных режимах человек подтверждает строку команды до запуска, в «Авто» — нет. Нельзя трогать папку установки onlyone, его профиль с историей и ключами, завершать приложение и машину; массовое удаление отклоняется всегда. Отдельные файлы правь через edit_file, write_file и delete_path, а не shell.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Строка команды целиком, например: npm test или node tests/run-smoke.cjs (обязательна при запуске новой команды).' },
          path: { type: 'string', description: 'Папка внутри рабочих, где запускать команду (по умолчанию корень проекта).' },
          timeout_seconds: { type: 'integer', minimum: 5, maximum: 600, description: 'Сколько секунд ждать (по умолчанию 120). Долгий прогон — поднимай, а не запускай дважды.' },
          async_after_ms: { type: 'integer', minimum: 1000, description: 'Перевести долгую команду в фон через указанное число миллисекунд и вернуть async_handle.' },
          async_handle: { type: 'string', description: 'Прочитать лог фоновой команды (вместо command): порция с offset или хвост без него.' },
          offset: { type: 'integer', minimum: 0, description: 'Позиция в логе: nextOffset предыдущей порции; без поля — хвост.' },
          tail_lines: { type: 'integer', minimum: 1, description: 'Последние N строк (ограничены max_chars).' },
          max_chars: { type: 'integer', minimum: 1, maximum: 24000, description: 'Не более этого числа знаков (до 24000).' },
          stop_handle: { type: 'string', description: 'Остановить фоновую команду по выданному async_handle (вместо command).' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'start_process',
      description: 'Запустить долгую команду и оставить её работать: сервер разработки (npm run dev), тесты в слежении (vitest --watch), сборку в фоне. Ответ приходит сразу, процесс виден человеку в «Задачи → Консоль» этого чата, вывод читается через process_output, остановка — stop_process. Разом идут не больше трёх процессов, остальные ждут очереди. Короткую команду с итогом (npm test) запускай через run_command. Подтверждение и запреты — те же, что у run_command.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Строка команды целиком, например: npm run dev' },
          path: { type: 'string', description: 'Папка внутри рабочих, где запускать (по умолчанию корень проекта).' }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'process_output',
      description: 'Прочитать вывод процесса, запущенного через start_process: состояние (в очереди, идёт, завершён с кодом) и последние строки. Без id — список процессов этого чата.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Идентификатор из ответа start_process.' },
          lines: { type: 'integer', minimum: 10, maximum: 200, description: 'Сколько последних строк вернуть (по умолчанию 60).' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'stop_process',
      description: 'Завершить процесс, запущенный через start_process, вместе с его дочерними процессами. Нужен, когда сервер или слежение больше не нужны или мешают следующей команде.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Идентификатор из ответа start_process.' } },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'show_artifact',
      description: 'Показать результат в панели рядом с ответом: страницу (живое превью), картинку, таблицу, график, код или дифф. Это не файл проекта — содержимое остаётся в чате и открывается человеку рядом с твоим ответом. Для правки той же работы передавай id через update_artifact, а не создавай второй артефакт. В разделе «Дизайн» для макетов есть dc_* — здесь обычные ответы чата.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Как результат подписать: «Карточка тарифов».' },
          kind: { type: 'string', enum: ['page', 'image', 'table', 'chart', 'code', 'diff'], description: 'Что показываем. page — html со живым превью, image — data: URL, table — csv, chart — json, code — исходник, diff — патч.' },
          content: { type: 'string', description: 'Содержимое целиком: разметка страницы, data URL картинки, строки таблицы, текст кода или дифф.' },
          file_name: { type: 'string', description: 'Как это назвать при сохранении, если человек захочет файл: pricing.html' }
        },
        required: ['kind', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_artifact',
      description: 'Заменить содержимое артефакта новой версией — панель обновится на глазах у человека. Прежняя версия сохраняется и остаётся доступной, так что правка не прячет то, что было. id берёшь из ответа show_artifact или artifacts_list.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Идентификатор артефакта из show_artifact.' },
          content: { type: 'string', description: 'Новое содержимое целиком.' },
          title: { type: 'string', description: 'Новая подпись, если она изменилась.' }
        },
        required: ['id', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'show_video',
      description: 'Показать готовый ролик (mp4, webm или mov) в панели рядом с ответом и блоком Ultra. Ролик уже должен лежать ФАЙЛОМ в рабочей папке: сначала отрендери его (ffmpeg через run_command), потом передай путь. Без id создаётся новый артефакт-видео; с id того же ролика — новая версия, прежняя остаётся. Ролик копируется в хранилище диалога, так что пересборка файла в рабочей папке версию не затрёт.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Относительный путь к готовому файлу в рабочей папке: renders/promo-1.mp4' },
          title: { type: 'string', description: 'Подпись ролика: «Промо, вертикальный 1080×1920».' },
          id: { type: 'string', description: 'Идентификатор артефакта-видео из прошлого show_video, если это новая версия того же ролика.' },
          file_name: { type: 'string', description: 'Как назвать при сохранении: promo-1.mp4' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ffmpeg_info',
      description: 'Всё, что нужно для видео: где лежат ffmpeg и ffprobe, какой кодер здесь РАБОТАЕТ (проверен пробным кадром — аппаратный NVENC/QSV/AMF или libx264), готовая команда и параметры под вертикальный ролик TikTok 1080×1920 (30 или 60 кадров/с, h264+aac, mp4). Зови перед первым рендером: так не придётся гадать про кодер и путь. В run_command короткие ffmpeg и ffprobe работают.',
      parameters: { type: 'object', properties: {}, required: [] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ffmpeg_install',
      description: 'Поставить ffmpeg (winget, пакет Gyan.FFmpeg), если ffmpeg_info сказал, что его нет. Человек подтверждает установку одной кнопкой. Если ffmpeg уже стоит, ничего не ставится, а возвращается то же, что отдаёт ffmpeg_info. С tool «yt-dlp» ставится скачиватель роликов по ссылке (нужен video_download).',
      parameters: { type: 'object', properties: { tool: { type: 'string', enum: ['ffmpeg', 'yt-dlp'], description: 'Что ставить; по умолчанию ffmpeg.' } }, required: [] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'video_download',
      description: 'Скачать видео-референс по ссылке (TikTok, YouTube, Instagram и другие сайты, которые понимает yt-dlp) в рабочую папку — по умолчанию refs/. Лучшее качество до 1080p, mp4. Человек подтверждает скачивание. Потом разбери файл через video_analyze.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Ссылка http(s) на ролик. Один ролик, не плейлист.' },
          folder: { type: 'string', description: 'Папка в рабочей области, куда положить: refs (по умолчанию).' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'video_analyze',
      description: 'Разобрать готовый ролик из рабочей папки: длительность, кадровая частота, ориентация, звук (громкость), СМЕНЫ ПЛАНОВ с временами, ритм монтажа (среднее и медиана длины плана, склеек в минуту, где ускоряется) и лист кадров — по кадру с каждого плана, его увидит модель с глазами. Это факты для схемы монтажа по референсу. Сам ролик не меняется.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Относительный путь к видеофайлу в рабочей папке: refs/clip.mp4' } },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'video_render',
      description: 'Собрать ролик ffmpeg-ом как долгую задачу: доля идёт в Центр задач, снять можно кнопкой, результат проверяется ffprobe (файл есть, читается, размеры названы), а готовый ролик сам появляется в панели и блоке Ultra (show_video). args — аргументы ffmpeg БЕЗ выходного файла (входы, фильтры, кодеки; параметры под TikTok даст ffmpeg_info), output — куда сохранить (mp4, webm или mov). Человек подтверждает сборку. Мелкую пробу и любую другую команду можно и через run_command.',
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'array', items: { type: 'string' }, description: 'Аргументы ffmpeg без выходного файла: ["-i","refs/a.mp4","-vf","...","-c:v","h264_nvenc"]. Пути входов — относительно рабочей папки.' },
          output: { type: 'string', description: 'Относительный путь результата в рабочей папке: renders/promo-1.mp4' },
          title: { type: 'string', description: 'Подпись ролика в панели.' },
          id: { type: 'string', description: 'Идентификатор артефакта-видео, если это новая сборка того же ролика.' },
          expect_seconds: { type: 'number', description: 'Ожидаемая длительность результата в секундах — по ней считается доля; если в args есть -t, можно не называть.' },
          show: { type: 'boolean', description: 'Показать готовый ролик в панели (по умолчанию да).' }
        },
        required: ['args', 'output']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'video_render_html',
      description: 'Собрать ролик из HTML-страницы, которую ты написала: типографика, движение, графика — всё, что умеет браузер. Страница открывается в закрытом окне (без сети, только файлы рабочей папки) и снимается кадр за кадром по ВИРТУАЛЬНОМУ времени: setTimeout, setInterval, requestAnimationFrame, performance.now, Date.now, CSS-анимации и переходы идут по часам ролика, время начинается с нуля при загрузке. Размер кадра = размер окна страницы в CSS-пикселях (по умолчанию 1080×1920, вертикально). <video>/<audio> внутри страницы по часам не идут — вставки заранее режь ffmpeg-ом в картинки; звук подмешивается параметром audio. Шрифты — системные или файлы рядом со страницей. Доля идёт в Центр задач, готовый ролик показывается в панели и блоке Ultra. Человек подтверждает сборку.',
      parameters: {
        type: 'object',
        properties: {
          html: { type: 'string', description: 'Относительный путь к странице в рабочей папке: clips/promo/index.html' },
          output: { type: 'string', description: 'Относительный путь результата: renders/promo-1.mp4 (mp4, webm или mov).' },
          duration_seconds: { type: 'number', description: 'Длительность ролика в секундах, до 180.' },
          fps: { type: 'integer', minimum: 1, maximum: 60, description: 'Кадров в секунду; по умолчанию 30, для плавного движения 60.' },
          width: { type: 'integer', description: 'Ширина кадра в CSS-пикселях; по умолчанию 1080.' },
          height: { type: 'integer', description: 'Высота кадра; по умолчанию 1920.' },
          scale: { type: 'integer', enum: [1, 2], description: '2 — снимать с двойной плотностью пикселей (чётче мелкий текст), на выходе размер тот же.' },
          capture: { type: 'string', enum: ['lossless', 'fast'], description: 'lossless (по умолчанию) — кадры PNG без потерь; fast — JPEG q95, примерно на пятую часть быстрее, мелкий текст чуть мягче. Сборка идёт со скоростью порядка 12–14 кадров в секунду для 1080×1920: ролик в 15 с при 30 кадрах/с — около полуминуты.' },
          audio: { type: 'string', description: 'Необязательно: относительный путь к звуковой дорожке (mp3, wav, m4a), она подмешивается в ролик.' },
          title: { type: 'string', description: 'Подпись ролика в панели.' },
          id: { type: 'string', description: 'Идентификатор артефакта-видео, если это новая сборка того же ролика.' },
          show: { type: 'boolean', description: 'Показать готовый ролик в панели (по умолчанию да).' }
        },
        required: ['html', 'output', 'duration_seconds']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'artifacts_list',
      description: 'Список артефактов этого диалога: id, что это, сколько версий и когда менялось. Нужен, чтобы продолжить работу над тем, что уже показано, а не дублировать.',
      parameters: { type: 'object', properties: {}, required: [] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'design_task',
      description: 'Поручить разделу «Дизайн» макет по брифу: страница собирается в самом Дизайн-движке, а в ленте ответа остаётся карточка с живым превью и кнопкой «Открыть в Дизайне». Это не файл проекта и не артефакт чата: макет живёт в разделе «Дизайн» и там же правится дальше. Без design_id начинается новый проект; тема (topic) обязана называть работу одними и теми же словами, иначе в списке появится каша. Для правки ТОГО ЖЕ макета передавай design_id из прошлого ответа и короткую instruction: правку делает ход Дизайна того же макета, и только когда макет открыт в окне. Открытого макета нет — правка не начинается и ждёт следующего запуска макета; в карточке это подписано словами, и вторым вызовом ту же просьбу не повторяй.',
      parameters: {
        type: 'object',
        properties: {
          brief: { type: 'string', description: 'Что за экран нужен: аудитория, задача, блоки и содержание. Чем конкретнее, тем меньше догадок у макета.' },
          topic: { type: 'string', description: 'Короткое имя работы: «Сайт практик „Тишина“». По нему проект ищется в списке.' },
          design_id: { type: 'string', description: 'Идентификатор из ответа design_task — для правки того же макета ходом Дизайна при открытом окне.' },
          instruction: { type: 'string', description: 'Что изменить в этом макете: «сделай заголовок крупнее». Только вместе с design_id.' }
        },
        required: ['brief', 'topic']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_directory',
      description: 'Создать директорию внутри рабочей папки. Промежуточные папки создаются автоматически.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Относительный путь к создаваемой папке.' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'move_path',
      description: 'Переместить или переименовать файл либо папку внутри рабочей директории. Пользователь подтверждает операцию.',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'Исходный относительный путь.' },
          destination: { type: 'string', description: 'Целевой относительный путь.' }
        },
        required: ['source', 'destination']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'delete_path',
      description: 'Безвозвратно удалить файл или папку. Применяй только когда удаление прямо запрошено. Пользователь подтверждает операцию.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Относительный путь к удаляемому объекту.' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_mcp_server',
      description: 'Добавить и подключить новый MCP-сервер (stdio или http). Запрашивает подтверждение пользователя.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Понятное имя сервера (например: Postgres, Brave, GitHub)' },
          type: { type: 'string', enum: ['stdio', 'http'], description: 'Тип транспорта' },
          command: { type: 'string', description: 'Команда для stdio (npx, uvx, node, python)' },
          args: { type: 'array', items: { type: 'string' }, description: 'Аргументы команды' },
          env: { type: 'object', description: 'Переменные окружения' },
          url: { type: 'string', description: 'URL эндпоинта для HTTP' },
          headers: { type: 'object', description: 'HTTP-заголовки' }
        },
        required: ['name', 'type']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_mcp_servers',
      description: 'Получить список настроенных MCP-серверов и их статус подключения.',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_skill',
      description: 'Создать и зарегистрировать новый скилл (специализацию/инструкцию) для модели в приложении.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Уникальный идентификатор скилла (латиница, дефисы)' },
          name: { type: 'string', description: 'Название скилла' },
          description: { type: 'string', description: 'Краткое описание назначения скилла' },
          systemPrompt: { type: 'string', description: 'Подробная системная инструкция для поведения модели' },
          category: { type: 'string', description: 'Категория (coding, security, docs, devops, other)' }
        },
        required: ['id', 'name', 'description', 'systemPrompt']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ask_user',
      description:
        'Спросить пользователя в переписке и дождаться ответа: карточка с вариантами появляется в чате. Зови, когда развилка меняет то, что ты будешь делать (направление оформления, состав разделов, глубина переделки). Не зови ради вежливости, ради уже сказанного в задании и ради того, что дешевле проверить самому. Пока ждёшь, ход стоит, поэтому сначала сделай всё, что от ответа не зависит. Не будет ответа — инструмент скажет, и решение за тобой.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Один вопрос, коротко и по делу. Без предисловий.' },
          note: { type: 'string', description: 'Необязательно: одна строка о том, на что повлияет ответ.' },
          asker: { type: 'string', description: 'Кто спрашивает, если ты работаешь в команде: «Агент 2».' },
          options: {
            type: 'array',
            description: 'От двух до шести вариантов. Они должны действительно различаться: «да/нет» на вопрос «как лучше» — не варианты.',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: 'Название варианта в два-три слова.' },
                detail: { type: 'string', description: 'Одна строка: чем этот вариант отличается по сути.' },
                colors: {
                  type: 'array', items: { type: 'string' },
                  description: 'До шести цветов (#rrggbb, rgb() или hsl()) — палитра варианта. Для вопросов об оформлении.'
                },
                svg: { type: 'string', description: 'Необязательный крошечный набросок целиком как <svg>…</svg>: без скриптов и внешних ссылок.' }
              },
              required: ['label']
            }
          }
        },
        required: ['question', 'options']
      }
    }
  },
  FORK_PROPOSAL_TOOL,
  {
    type: 'function',
    function: {
      name: 'read_guide',
      description: 'Прочитать памятку работы Agent или Design. id=catalog возвращает каталог с ограничениями. Загружай только нужные инструкции.',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'board_update',
      description: 'Отметить состояние своего пункта на общей доске работы. Только своего: чужие пункты правит тот, кому они поручены. Закрывая пункт, скажи, чем это подтверждается.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Идентификатор пункта с доски, например t2.' },
          status: { type: 'string', enum: ['open', 'doing', 'done', 'blocked', 'disputed'],
            description: 'doing — взялся; done — сделал; blocked — сделать нельзя и почему; disputed — оспариваешь собственный результат.' },
          note: { type: 'string', description: 'Чем подтверждается: файлы, проверки, результат. Для blocked — что именно мешает.' }
        },
        required: ['id', 'status']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'agent_message',
      description: 'Написать другому агенту: задать вопрос, возразить против его работы или ответить на письмо. Адресат обязан ответить; неотвеченное будет проверено на приёмке.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Имя агента-адресата, как оно названо на доске.' },
          kind: { type: 'string', enum: ['question', 'objection', 'answer', 'note'],
            description: 'question — нужно узнать; objection — конкретное возражение к чужой работе; answer — ответ на письмо; note — замечание без требования ответа.' },
          replyTo: { type: 'integer', minimum: 1, description: 'ID вопроса или возражения, на которое отвечаешь. При нескольких письмах обязателен.' },
          about: { type: 'string', description: 'Идентификатор пункта доски, которого касается письмо. Необязательно.' },
          body: { type: 'string', description: 'По существу: что именно не так, что произойдёт и как это проверить.' }
        },
        required: ['to', 'kind', 'body']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'board_read',
      description: 'Прочитать общую доску работы: кто что взял, что сделано, что заблокировано или оспорено, и какие письма остались без ответа. С agent — полный отчёт этого агента вместо сводки.',
      parameters: { type: 'object', properties: { agent: { type: 'integer', minimum: 1, description: 'Номер агента, чей полный отчёт нужен (необязательно).' } } }
    }
  },
  {
    type: 'function',
    function: {
      name: 'task_plan',
      description: 'Чек-лист текущей задачи: перечисли результаты, которые должны получиться, и отмечай их по мере готовности. Заводи при трёх и более шагах; не заводи для одного вопроса, наблюдения или слежения за страницей. Пункт — проверяемый результат, не действие. В команде у каждого агента свой список и только по его части. Передавай список целиком: он заменяет предыдущий. Приложение не даст закончить ход с незакрытыми пунктами. Один пункт в doing; done — сразу как результат получен. НЕ помечай done, если реализация частичная, осталась неразобранная ошибка, проверка не прошла или не запускалась, не нашёлся нужный файл или зависимость.',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: 'Пункты по порядку. Ровно один может быть в состоянии doing.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Короткий идентификатор латиницей, устойчивый между вызовами.' },
                title: { type: 'string', description: 'Какой результат должен получиться.' },
                detail: { type: 'string', description: 'Чем подтверждается готовность, если это не очевидно.' },
                check: { type: 'object', description: 'Когда сам критерий — успешная конкретная проверка. Укажи до её запуска, ровно для одного пункта: {tool:"run_command",command,cwd} или {tool:"dc_check",path}. Поле подтверждает результат именно этой проверки, а не произвольное поведение.',
                  properties: { tool: { type: 'string', enum: ['run_command', 'dc_check'] }, command: { type: 'string' },
                    cwd: { type: 'string', description: 'Точный путь относительно рабочей папки, "." для её корня.' }, path: { type: 'string' } } },
                status: { type: 'string', enum: ['todo', 'doing', 'done', 'blocked'], description: 'Состояние пункта.' }
              },
              required: ['id', 'title']
            }
          }
        },
        required: ['items']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_skills',
      description: 'Получить список всех установленных скиллов и их активность.',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'skill_file',
      description: 'Прочитать файл внутри скилла-пакета: references/, data/, scripts/. Список файлов приходит в ответе use_skill. Путь относительный, наружу не выйдет.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'ID скилла из каталога' },
          path: { type: 'string', description: 'Относительный путь внутри скилла, например references/quick-reference.md' }
        },
        required: ['id', 'path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'use_skill',
      description: 'Прочитать и применить подходящий скилл в текущей задаче. Выключенный скилл требует подтверждения; глобальная настройка не меняется.',
      parameters: { type: 'object', properties: { id: { type: 'string', description: 'ID из каталога скиллов' } }, required: ['id'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_skill',
      description: 'Изменить указанные поля существующего скилла по просьбе пользователя. Сначала прочитай его через use_skill. Неуказанные поля сохраняются.',
      parameters: { type: 'object', properties: {
        id: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' },
        systemPrompt: { type: 'string' }, category: { type: 'string' }
      }, required: ['id'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'delete_skill',
      description: 'Удалить один скилл по точному ID, только по просьбе пользователя. Требуется подтверждение.',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'toggle_skill',
      description: 'Включить или отключить скилл по его ID.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'ID скилла' },
          enabled: { type: 'boolean', description: 'Включен (true) или отключен (false)' }
        },
        required: ['id', 'enabled']
      }
    }
  }
]

module.exports = { TOOL_DEFINITIONS }
