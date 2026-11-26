import 'package:cloud_functions/cloud_functions.dart';

/// Credentials and OTP verification live only in Google Functions.
/// The client never receives a code or grants itself a verified phone claim.
class BuyerPhoneSignIn {
  static String? _challengeId;
  static DateTime? _retryAt;
  static DateTime? _expiresAt;
  static String phone = '';

  static FirebaseFunctions get _functions =>
      FirebaseFunctions.instanceFor(region: 'us-central1');

  static String normalize(String value) {
    var digits = value.replaceAll(RegExp(r'\D'), '');
    if (digits.length == 11 && digits.startsWith('8')) {
      digits = '7${digits.substring(1)}';
    }
    if (!RegExp(r'^7\d{10}$').hasMatch(digits)) {
      throw const FormatException('Введите номер в формате +7 701 123 45 67');
    }
    return '+$digits';
  }

  static Future<void> sendCode(String value) async {
    final requestedPhone = normalize(value);
    if (requestedPhone == phone &&
        _retryAt != null &&
        DateTime.now().isBefore(_retryAt!)) {
      throw const FormatException(
          'Повторный код можно запросить через минуту.');
    }
    final result = await _functions
        .httpsCallable('requestBuyerSmsCode')
        .call({'phone': requestedPhone});
    final id = result.data['challengeId'];
    if (id is! String || id.isEmpty) {
      throw StateError('Не удалось отправить код');
    }
    phone = requestedPhone;
    _challengeId = id;
    _retryAt = DateTime.now().add(const Duration(seconds: 60));
    _expiresAt = DateTime.now().add(const Duration(minutes: 5));
  }

  static Future<String> verify(String code) async {
    if (!RegExp(r'^\d{6}$').hasMatch(code.trim())) {
      throw const FormatException('Введите шесть цифр из SMS');
    }
    if (_challengeId == null ||
        _expiresAt == null ||
        !DateTime.now().isBefore(_expiresAt!)) {
      throw const FormatException(
          'Код истёк. Запросите новый код на экране входа.');
    }
    final result = await _functions
        .httpsCallable('verifyBuyerSmsCode')
        .call({'challengeId': _challengeId, 'code': code.trim()});
    final token = result.data['token'];
    if (token is! String || token.isEmpty) {
      throw StateError('Не удалось завершить вход');
    }
    _challengeId = null;
    _expiresAt = null;
    return token;
  }
}
