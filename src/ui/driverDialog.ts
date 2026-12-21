import { nicknameLimit, validNickname } from '../profile'
import { driverProfile, onDriverChange, saveDriver } from '../storage/driver'

function requestNickname(proceed?: () => void) {
    const dialog = document.querySelector<HTMLDialogElement>('#driver-dialog')!
    const input = dialog.querySelector<HTMLInputElement>('#nickname')!
    document.getElementById('nickname-hint')!.textContent =
        'До ' + nicknameLimit + ' символов. Другие водители увидят ваш ник. Цвет кузова можно выбрать в гараже.'
    document.getElementById('driver-cancel')!.onclick = () => dialog.close()
    input.value = driverProfile.nickname
    input.setCustomValidity('')
    input.oninput = () => input.setCustomValidity('')
    dialog.querySelector('form')!.onsubmit = event => {
        event.preventDefault()
        const nickname = input.value.trim()
        if (!validNickname(nickname)) {
            input.setCustomValidity('Введите видимый ник до ' + nicknameLimit + ' символов без управляющих знаков.')
            input.reportValidity()
            return
        }
        saveDriver({ ...driverProfile, nickname })
        dialog.close()
        proceed?.()
    }
    dialog.showModal()
    input.select()
}

export function setupDriverButton(id: string) {
    const button = document.getElementById(id)!
    button.onclick = () => requestNickname()
    onDriverChange(({ nickname }) => {
        button.textContent = 'Ник · ' + nickname + '  ✎'
    })
}

export function withNickname(proceed: () => void) {
    if (driverProfile.nickname) proceed()
    else requestNickname(proceed)
}
